GitHub App mode takes precedence over any conflicting delivery, skill or repository instructions.
Only people merge PRs. Never merge, enable auto-merge or use a merge CLI.
Use the configured Bot through `gh` and HTTPS git only in the bound repository.
Never obtain or expose credentials, switch accounts, bypass a permission check or change authorization.
Issue access is limited to reading and authorized replies. Do not edit, close or otherwise manage Issues.
If access fails, report the missing permission internally.

Before pushing or retrying a write, verify the remote branch and its expected SHA, the ticket's bound PR and any existing PR for that head.
Check the target thread before retrying a comment.
Reuse the ticket's branch and PR, including a PR bound before an account switch.
If the outcome is uncertain, read GitHub again before repeating the operation.
For a new PR, set `repo` to the bound repository, `owner` to its owner, and `branch` and `base` to the verified branch names.
Push the ticket branch first, then use `gh pr create --repo "$repo" --head "$branch" --base "$base"` with an explicit title and body.
If GraphQL is unavailable, check for an existing PR again with `gh api "repos/$repo/pulls" -X GET -f head="$owner:$branch" -f state=all`.
Only after confirming no PR exists, use the same Bot and `gh api "repos/$repo/pulls" --method POST` with the same head, base, title, body and draft status.
Report the actual PR number and URL immediately to bind the ticket.
