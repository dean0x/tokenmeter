# Contributing to tokenmeter

Thank you for your help.

## Report a bug or ask for a feature

1. Search the [issues](https://github.com/dean0x/tokenmeter/issues) first.
2. If no issue matches, open a new issue. Use the bug report form or the feature request form.
3. Do not report a security problem in a public issue. Follow [SECURITY.md](SECURITY.md).

## Build and test

```bash
git clone https://github.com/dean0x/tokenmeter.git
cd tokenmeter
npm ci
npm run build
npm run typecheck
npm test
```

tokenmeter needs Node.js 22 or later.

The tests need Node.js 22.18 or later.
Build the command before you run a test that calls it.
To run one test file:

```bash
npm run build
node --test test/cli.test.ts
```

The tests keep every write inside a folder of their own, `state-test/`.
They never use your home folder or your real data folder.

## Pull requests

1. Make a branch from `main`.
2. Make the change. Add or update tests where the project has tests.
3. Do the checks in the "Build and test" section and make sure that they pass.
4. Open a pull request against `main` and fill in the template.

The maintainer squash-merges each pull request.
The pull request title becomes the commit title.
Use a [Conventional Commits](https://www.conventionalcommits.org/) title, for example `fix: handle an empty file`.

## License

By contributing, you agree that your contributions are licensed under the MIT License.
