---
trigger: always_on
description: Always verify, commit, and push fixes to the repository remote
---

# Always Push Verified Fixes

- After making code fixes and verifying that tests (`npm run test:ci`) and builds (`npm run build:pwa`) pass, always commit and push the sanitized repository changes to the remote default branch before finishing.
- Exclude generated build outputs, caches, and dependencies (`node_modules/`, `dist/`, `.quasar/`, logs) from commits.
- When `git` is not available locally, push the exact changed and added repository files via the GitHub Git Data API (`gh api`) using a fast-forward update (`force: false`).
- Always report the pushed commit SHA and branch ref in the final response.
