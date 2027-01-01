## What this changes

<!-- One or two sentences. Link the issue: Closes #123 -->

## Why

<!-- The problem it solves, and for whom. -->

## How it was tested

- [ ] `npm run check` passes
- [ ] `npm test` passes (20/20)
- [ ] Added/updated a selftest assertion for behavioural changes
- [ ] Ran `npm run bench` and the hot path did not regress (numbers below)

```
before:
after:
```

## Checklist

- [ ] No new dependencies added
- [ ] Request fields are backwards compatible (new ones optional)
- [ ] Failure paths carry a one-line `diagnosis`; success stays noise-free
- [ ] Docs (README / CLI help / MCP description) updated if the API changed
- [ ] No secrets, tokens or personal paths in the diff
