import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DeleteItemCommand, DynamoDBClient, PutItemCommand, QueryCommand } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import {
  FEATURE_CONFIG_SUBJECT_KEY,
  FEATURE_ROLLOUT_MODES,
  featureUserSubjectKey,
  getFeatureAccess as getSharedFeatureAccess,
  httpError,
  jsonResponse,
  listCognitoUsers,
  parseJsonBody,
  parseRoles,
  readFeatureConfig,
} from "grantwell-shared";

const dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const cognitoClient = new CognitoIdentityProviderClient({
  region: process.env.AWS_REGION || "us-east-1",
});

const TABLE_NAME = process.env.FEATURE_ROLLOUT_TABLE_NAME;
const USER_POOL_ID = process.env.USER_POOL_ID;

export const handler = async (event) => {
  try {
    if (!TABLE_NAME || !USER_POOL_ID) {
      return jsonResponse(500, { message: "Feature rollouts are not configured" });
    }

    const userContext = getUserContext(event);
    const method = event.requestContext?.http?.method || "GET";
    const rawPath = event.rawPath || "";
    const featureKey = event.pathParameters?.featureKey;

    if (rawPath === "/feature-rollouts/me" && method === "GET") {
      const [searchAccess, maintenanceAccess] = await Promise.all([
        getFeatureAccess("ai-grant-search", userContext.email),
        getFeatureAccess("maintenance-mode", userContext.email),
      ]);
      return jsonResponse(200, {
        email: userContext.email,
        roles: userContext.roles,
        canManageFeatureRollouts: hasRole(userContext.roles, "Developer"),
        features: {
          aiGrantSearch: searchAccess,
          maintenanceMode: maintenanceAccess,
        },
      });
    }

    requireDeveloperManager(userContext.roles);

    if (!featureKey) {
      return jsonResponse(400, { message: "Feature key is required" });
    }

    if (rawPath.endsWith("/users") && method === "GET") {
      const query = event.queryStringParameters?.query || "";
      const role = event.queryStringParameters?.role || "";
      const [users, allowlistedUsers] = await Promise.all([
        searchUsers(query, role),
        listAllowlistedUsers(featureKey),
      ]);
      const allowlistSet = new Set(allowlistedUsers.map((item) => item.email));
      return jsonResponse(200, {
        featureKey,
        query,
        role,
        users: users.map((user) => ({
          ...user,
          hasAccess: allowlistSet.has(user.email),
        })),
      });
    }

    if (rawPath.includes("/users/") && (method === "PUT" || method === "DELETE")) {
      const email = normalizeEmail(decodeURIComponent(event.pathParameters?.email || ""));
      if (!email) {
        return jsonResponse(400, { message: "Email is required" });
      }
      if (method === "PUT") {
        await grantUserAccess(featureKey, email, userContext.email);
      } else {
        await revokeUserAccess(featureKey, email);
      }

      const access = await getFeatureAccess(featureKey, email);
      return jsonResponse(200, {
        featureKey,
        email,
        access,
      });
    }

    if (method === "GET") {
      const [config, users] = await Promise.all([
        getFeatureConfig(featureKey),
        listAllowlistedUsers(featureKey),
      ]);
      return jsonResponse(200, {
        featureKey,
        ...config,
        users,
      });
    }

    if (method === "PATCH") {
      const body = parseJsonBody(event.body);
      if (!FEATURE_ROLLOUT_MODES.has(body.mode)) {
        return jsonResponse(400, { message: "mode must be one of: all, allowlisted, disabled" });
      }
      await putFeatureConfig(featureKey, body.mode, userContext.email);
      const updated = await getFeatureConfig(featureKey);
      return jsonResponse(200, {
        featureKey,
        ...updated,
      });
    }

    return jsonResponse(405, { message: "Method not allowed" });
  } catch (error) {
    console.error("Feature rollout error:", error);
    const statusCode = error?.statusCode || 500;
    return jsonResponse(statusCode, {
      message: error?.message || "Feature rollout request failed",
    });
  }
};

function getUserContext(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims || {};
  // Allowlist entries are emails, and an unverified one may be anyone's address.
  const email = String(claims.email_verified) === "true" ? normalizeEmail(claims.email) : "";
  if (!email) throw httpError(401, "Authenticated user email is missing");

  return {
    email,
    roles: parseRoles(claims["custom:role"]),
  };
}

function hasRole(roles, requiredRole) {
  return new Set(roles).has(requiredRole);
}

function requireDeveloperManager(roles) {
  if (!hasRole(roles, "Developer")) throw httpError(403, "User is not authorized to manage feature rollouts");
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function getFeatureConfig(featureKey) {
  return readFeatureConfig(dynamoClient, TABLE_NAME, featureKey);
}

function getFeatureAccess(featureKey, email) {
  return getSharedFeatureAccess(dynamoClient, TABLE_NAME, featureKey, email);
}

async function putFeatureConfig(featureKey, mode, updatedBy) {
  await dynamoClient.send(
    new PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        featureKey: { S: featureKey },
        subjectKey: { S: FEATURE_CONFIG_SUBJECT_KEY },
        mode: { S: mode },
        updatedAt: { S: new Date().toISOString() },
        updatedBy: { S: updatedBy },
      },
    })
  );
}

async function listAllowlistedUsers(featureKey) {
  const items = [];
  let lastKey;
  do {
    const response = await dynamoClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "featureKey = :featureKey AND begins_with(subjectKey, :subjectPrefix)",
        ExpressionAttributeValues: {
          ":featureKey": { S: featureKey },
          ":subjectPrefix": { S: "USER#" },
        },
        ExclusiveStartKey: lastKey,
      })
    );
    items.push(...(response.Items || []));
    lastKey = response.LastEvaluatedKey;
  } while (lastKey);

  return items
    .map((item) => unmarshall(item))
    .map((item) => ({
      email: normalizeEmail(item.email),
      grantedAt: item.grantedAt || null,
      grantedBy: item.grantedBy || null,
    }))
    .sort((a, b) => a.email.localeCompare(b.email));
}

async function grantUserAccess(featureKey, email, grantedBy) {
  await dynamoClient.send(
    new PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        featureKey: { S: featureKey },
        subjectKey: { S: featureUserSubjectKey(email) },
        email: { S: email },
        grantedAt: { S: new Date().toISOString() },
        grantedBy: { S: grantedBy },
      },
    })
  );
}

async function revokeUserAccess(featureKey, email) {
  await dynamoClient.send(
    new DeleteItemCommand({
      TableName: TABLE_NAME,
      Key: {
        featureKey: { S: featureKey },
        subjectKey: { S: featureUserSubjectKey(email) },
      },
    })
  );
}

async function searchUsers(query, roleFilter) {
  const trimmedQuery = String(query || "").trim();
  const normalizedRoleFilter = normalizeRoleFilter(roleFilter);
  const filter = trimmedQuery ? `email ^= "${escapeFilterValue(trimmedQuery.toLowerCase())}"` : undefined;

  const { users: allUsers } = await listCognitoUsers(cognitoClient, USER_POOL_ID, { filter });

  return allUsers
    .map((user) => mapCognitoUser(user))
    .filter((user) => Boolean(user.email))
    .filter((user) => matchesRoleFilter(user.roles, normalizedRoleFilter))
    .sort((a, b) => a.email.localeCompare(b.email));
}

function mapCognitoUser(user) {
  const attributes = Object.fromEntries(
    (user.Attributes || []).map((attribute) => [attribute.Name, attribute.Value || ""])
  );
  return {
    username: user.Username || "",
    email: normalizeEmail(attributes.email),
    status: user.UserStatus || "UNKNOWN",
    enabled: user.Enabled !== false,
    roles: parseRoles(attributes["custom:role"]),
  };
}

function normalizeRoleFilter(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return ["admin", "developer", "user"].includes(normalized) ? normalized : null;
}

function matchesRoleFilter(roles, roleFilter) {
  if (!roleFilter) {
    return true;
  }
  const normalizedRoles = roles.map((role) => role.toLowerCase());
  if (roleFilter === "admin") {
    return normalizedRoles.includes("admin");
  }
  if (roleFilter === "developer") {
    return normalizedRoles.includes("developer");
  }

  return !normalizedRoles.includes("admin") && !normalizedRoles.includes("developer");
}

function escapeFilterValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
