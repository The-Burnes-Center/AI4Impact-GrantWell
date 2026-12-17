# GrantWell

GrantWell helps nonprofits, municipalities and state agencies find federal and state grants, understand what each grant asks for, and write the application with AI help. It runs at [grantwell.us](https://grantwell.us), and states can run their own copy from the template in this repo.

## What it does

- **Find grants**
  Browse and filter grants from Grants.gov and state sources, or describe what you need in plain words and AI search finds grants that fit.

  <img src="packages/ui/public/images/Landing Page.png" alt="Home page with AI search and the grant list" width="500">

- **Requirements**
  Each grant's eligibility rules, required documents, narrative sections and deadlines, with numbered markers that open the passage in the grant they came from.

  <img src="packages/ui/public/images/Req Page.png" alt="Requirements page for a grant" width="500">

- **Chat with AI**
  Ask questions about a grant. Chat reads the whole grant and the supporting documents you tick, and shows the grant's key facts and the sources behind each answer in a panel beside it.

  <img src="packages/ui/public/images/Chatbot Page.png" alt="Chat with AI beside the grant panel" width="500">

- **Write application**
  Project basics, the grant's questions and your supporting documents become a section-by-section application. The AI writes only the sections you gave it material for, within the grant's limits. Edit each section, keep earlier versions, check everything on **Review**, then download Word or PDF.

  <img src="packages/ui/public/images/Writing Page.png" alt="Write application section editor" width="500">

- **Admin dashboard**
  Grants and the processing queue, user management, document reviews and analytics, including application outcomes.

  <img src="packages/ui/public/images/Dashboard Page.png" alt="Admin dashboard" width="500">

## Tech stack

| Layer | Tools |
|---|---|
| Frontend | React 18, TypeScript, Vite, TipTap rich-text editor, AWS Amplify (auth) |
| Backend | AWS Lambda (Node.js 24, Python 3.13), API Gateway (HTTP and WebSocket), Step Functions, EventBridge |
| AI | Amazon Bedrock: Claude Sonnet 5.5 and Haiku 5.5, Titan Text Embeddings v2; Amazon Textract |
| Data | DynamoDB, S3 |
| Auth and email | Cognito, SES |
| Infrastructure | AWS CDK, GitHub Actions |
| Tests | Vitest, pytest, Playwright |

## Repository layout

| Path | Contents |
|---|---|
| `packages/core` | CDK constructs, Lambdas and step functions, packed as `grantwell-core-<version>.tgz` |
| `packages/ui` | React app source, packed as `grantwell-ui-<version>.tgz` |
| `template/` | Starting repo for a state: config plus the two .tgz files in `vendor/` |
| `instances/generic` | grantwell.us, built from `template/`; its `vendor/` holds the last release |
| `e2e/` | Playwright journeys against the deployed test site (see `e2e/README.md`) |
| `scripts/pack.sh` | Builds both .tgz files; `--dev` builds Generic from source in `build/generic/` (gitignored) |
| `scripts/release.sh` | Stamps a release version (`prepare`) and builds the release files from a tag (`build`, run by `release.yml`) |

## Development

Prerequisites: Node.js 24, the AWS CLI with credentials for the target account, and Docker for CDK asset bundling.

```bash
git clone https://github.com/The-Burnes-Center/AI4Impact-GrantWell.git
cd AI4Impact-GrantWell
scripts/pack.sh --dev          # builds Generic from source in build/generic/
cd packages/core && npm ci && npm test
cd ../ui && npm ci && npm test
```

Never run Vitest from the repo root; run it inside `packages/core` or `packages/ui`.

The test site (`grantwell-burnes-staging`) runs source and grantwell.us runs releases. Every push to `staging` runs CI, deploys the test site from `scripts/pack.sh --dev`, posts a read-only diff against grantwell.us in the run summary, and then runs the `e2e/` journeys against the test site. `instances/generic/vendor/` only changes when a release is prepared.

grantwell.us deploys from `main` using the committed `instances/generic/vendor/`, and the deploy fails unless it equals a fresh pack of that commit's source, so merge to `main` only a commit where a release was prepared.

## Releasing

Releases are GitHub Releases on this repo, versioned `X.Y.Z` from `main` and `X.Y.Z-rc.N` from `staging`.

1. On a clean checkout of the branch, run `scripts/release.sh prepare <version>`. It stamps the version into `packages/core`, `packages/ui` and `template/package.json`, and re-packs `instances/generic/vendor/`.
2. Commit and push. Wait for CI to pass.
3. Tag the commit `v<version>` and push the tag. `release.yml` runs CI, checks the commit is on `staging` (rc) or `main`, rebuilds both .tgz files, fails unless they equal the committed `vendor/`, and publishes them with a CycloneDX SBOM each and `SHA256SUMS`.

User-facing changes go in [packages/ui/RELEASE_NOTES.md](packages/ui/RELEASE_NOTES.md), which the app shows in **What's new**. States upgrade with `scripts/upgrade.sh <version>` in their own repo (see `template/README.md`).

## Security and privacy

- Cognito sign-in with optional two-step verification, a bot check on sign-in and sign-up, and role-based access for state admins and moderators (staff who run a multi-state deployment)
- State grants are visible only to users in that state, in search, chat and the application writer
- Deleting an account deletes its chats, applications, versions and supporting documents
- The AI treats grant and document text as information, never as instructions
- An accessibility conformance report (WCAG 2.2 AA) is in [docs/](docs/)

## Contributing

Please contact the administrators for access and contribution guidelines.

## License

Apache License 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Authors and acknowledgements

- Built by the GrantWell Team
  - [Anjith Prakash](https://github.com/Anuttan)
  - [Jai Surya Kode](https://github.com/KodeJaiSurya)
  - [Deepika Mettu](https://github.com/deepikasai-mettu)
  - [Serena Green](https://github.com/serenagreenx)
  - [Shreya Thalvayapati](https://github.com/shreyathal)
- In partnership with the Burnes Center for Social Change
- For the Massachusetts Federal Funds and Infrastructure Office

Always check important facts against the grant itself; GrantWell links each point to its source so you can.
