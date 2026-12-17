import { useEffect, useState } from "react";
import { useApiClient } from "../../hooks/use-api-client";
import { PROFILE_FORM, REGIONS } from "../../common/instance";
import {
  type Answers,
  EMPTY_ANSWERS,
  FIELD_ORDER,
  fieldId,
  problems,
  sameAnswers,
  toInput,
} from "../../components/profile-form/profile-form-logic";

/** Organization details (agency, organization, title, region) or the structured profile answers: load, edit and save. */
export function useOrganizationProfile() {
  const apiClient = useApiClient();
  const [orgAgency, setOrgAgency] = useState("");
  const [orgOrganization, setOrgOrganization] = useState("");
  const [orgJobTitle, setOrgJobTitle] = useState("");
  const [orgRegion, setOrgRegion] = useState("");
  const [orgBaseline, setOrgBaseline] = useState({ agency: "", organization: "", jobTitle: "", region: "" });
  const [orgSaving, setOrgSaving] = useState(false);
  const [orgError, setOrgError] = useState<string | null>(null);
  const [orgMissing, setOrgMissing] = useState<string[]>([]);
  const [orgSaved, setOrgSaved] = useState(false);
  // The structured profile step's answers, on deployments that have it (PROFILE_FORM).
  const [answers, setAnswers] = useState<Answers>(EMPTY_ANSWERS);
  const [answersBaseline, setAnswersBaseline] = useState<Answers>(EMPTY_ANSWERS);
  const [answersSubmitted, setAnswersSubmitted] = useState(false);

  useEffect(() => {
    let active = true;
    apiClient.userProfile
      .getProfile()
      .then((p) => {
        if (!active) return;
        setOrgAgency(p.agency || "");
        setOrgOrganization(p.organization || "");
        setOrgJobTitle(p.jobTitle || "");
        const region = REGIONS.includes(p.region) ? p.region : "";
        setOrgRegion(region);
        if (p.applicantType) {
          const loaded = {
            applicantType: p.applicantType,
            organization: p.organization || "",
            jobTitle: p.jobTitle || "",
            locations: p.locations ?? [],
          };
          setAnswers(loaded);
          setAnswersBaseline(loaded);
        }
        setOrgBaseline({
          agency: p.agency || "",
          organization: p.organization || "",
          jobTitle: p.jobTitle || "",
          region,
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiClient]);

  const orgDirty =
    orgAgency.trim() !== orgBaseline.agency.trim() ||
    orgOrganization.trim() !== orgBaseline.organization.trim() ||
    orgJobTitle.trim() !== orgBaseline.jobTitle.trim() ||
    orgRegion !== orgBaseline.region;

  const onSaveOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orgDirty) return;
    const missing = [
      !orgAgency.trim() && "profile-agency",
      !orgOrganization.trim() && "profile-org",
      !orgJobTitle.trim() && "profile-title",
      REGIONS.length > 0 && !orgRegion && "profile-region",
    ].filter((id): id is string => Boolean(id));
    setOrgMissing(missing);
    if (missing.length) {
      setOrgError("Fill in the fields marked below.");
      document.getElementById(missing[0])?.focus();
      return;
    }
    setOrgSaving(true);
    setOrgError(null);
    setOrgSaved(false);
    try {
      await apiClient.userProfile.updateProfile({
        agency: orgAgency.trim(),
        organization: orgOrganization.trim(),
        jobTitle: orgJobTitle.trim(),
        ...(REGIONS.length && { region: orgRegion }),
      });
      setOrgBaseline({
        agency: orgAgency.trim(),
        organization: orgOrganization.trim(),
        jobTitle: orgJobTitle.trim(),
        region: orgRegion,
      });
      setOrgSaved(true);
    } catch {
      setOrgError("Could not save your organization details.");
    } finally {
      setOrgSaving(false);
    }
  };

  const answersDirty = !sameAnswers(answers, answersBaseline);

  const onSaveAnswers = async (e: React.FormEvent) => {
    e.preventDefault();
    const form = PROFILE_FORM;
    if (!form || !answersDirty) return;
    const found = problems(form, answers);
    const first = FIELD_ORDER.find((f) => found[f]);
    setAnswersSubmitted(true);
    if (first) {
      setOrgError("Fill in the fields marked below.");
      document.getElementById(fieldId("profile", first))?.focus();
      return;
    }
    setOrgSaving(true);
    setOrgError(null);
    setOrgSaved(false);
    try {
      const input = toInput(form, answers);
      await apiClient.userProfile.updateProfile(input);
      setAnswers(input);
      setAnswersBaseline(input);
      setAnswersSubmitted(false);
      setOrgSaved(true);
    } catch {
      setOrgError("Could not save your organization details.");
    } finally {
      setOrgSaving(false);
    }
  };

  return {
    orgAgency, setOrgAgency, orgOrganization, setOrgOrganization, orgJobTitle, setOrgJobTitle, orgRegion, setOrgRegion,
    orgSaving, orgError, orgMissing, setOrgMissing, orgSaved, setOrgSaved, orgDirty, onSaveOrg,
    answers, setAnswers, answersSubmitted, answersDirty, onSaveAnswers,
  };
}
