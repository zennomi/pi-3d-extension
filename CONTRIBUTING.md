# Contributing

Thanks for helping improve this Pi package.

## Development

Use Node.js 24 and npm from the repository root, matching CI.

```bash
npm ci
npm run ci
```

Tests must not require network access, API tokens or a configured Pi account.

## Local Pi testing

```bash
pi -e .
```

## Pull requests

Before opening a PR:

- Run `npm run ci`
- Update docs when behavior changes
- Update `CHANGELOG.md` for user-facing changes
- Keep package contents small and intentional
- Check the package contents with `npm pack --dry-run`.
