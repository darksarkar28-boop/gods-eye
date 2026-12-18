# Before implementing or opening a pull request

- Read [tracker #1](https://github.com/darksarkar28-boop/gods-eye/issues/1), the linked issue and discussions, [CONTRIBUTING.md](CONTRIBUTING.md) and [current behaviour](docs/CURRENT-STATE.md). Check current main and open PRs for overlapping work.
- Map each acceptance criterion to observable behaviour and a test. Reproduce a bug before changing code. Keep regression tests in src or server as *.test.mjs. Register repeatable, credential-free feature checks in scripts/qa-roadmap.mjs.
- Follow the [pre-PR checks](CONTRIBUTING.md#pre-pr-checks) and fill in the [PR template](.github/pull_request_template.md). Keep failures, skips and unverified items visible. Use a draft for unfinished work.
- Never weaken assertions, remove tests, expose secrets, or claim that fixtures prove live data or hardware performance. Leave approval, merging and roadmap checkboxes to the maintainer.
