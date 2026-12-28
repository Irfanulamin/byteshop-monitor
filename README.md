# ByteShop Monitor

Checks ByteShop's Eldorado.gg account listings every 5 minutes on GitHub Actions and posts new, expired, and removed or sold accounts to Discord. Snapshots live in `state.json`, which the workflow creates and commits.

## Setup

1. In Discord, open the channel settings, then Integrations, Webhooks, New Webhook, and copy the URL.
2. Push this folder to a new GitHub repository, on the default branch.
3. In the repository, open Settings, Secrets and variables, Actions, New repository secret. Name it `DISCORD_WEBHOOK_URL` and paste the URL.

## Manual test

1. Open Actions, ByteShop Monitor, Run workflow.
2. The first run saves the baseline and sends nothing. Check that `state.json` appeared in the repository.
3. To see a green alert, delete one offer from `state.json` (its whole `"id": { ... }` block, keeping the JSON valid), commit, and run the workflow again.
4. To see a yellow alert, copy one offer block, change its id to `test-sold`, commit, and run again. For a red alert, do the same with the id `test-expired` and set its `expireDate` to a past date.

## Good to know

- **Use a public repository.** Scheduled runs every 5 minutes are about 8,600 runs a month, each billed as at least one minute. Private repositories on the free plan include 2,000.
- **GitHub schedules are not exact.** Runs often start several minutes late and can be skipped when GitHub is busy.
- **A blocked request is not a failed run.** If Eldorado refuses GitHub's servers, the run stays green and shows a warning. Open the first few runs and check for it.
- An account that is listed and gone again between two runs is never seen.
