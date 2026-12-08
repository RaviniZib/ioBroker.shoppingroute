# Contributing

Contributions are welcome.

The most important architectural rule is the Alexa-list safety invariant:

**shoppingroute must not create, delete or complete Alexa list entries.**

Do not add writes to Alexa2 list-item states or `completed`. Direct Amazon PUT/DELETE/batch-CREATE changes require a design review, explicit safety handling and final direct verification.

Before opening a pull request:

```bash
npm install
npm run build
npm test
```

Please include tests for changes to parsing or sorting behavior.

## Release checklist

- In the release PR, check that `package.json`, `io-package.json`, both READMEs and both user guides identify the same current release.
- Update the German and English guides and changelogs in the same PR, even if the release is maintenance-only. Keep historical versions labeled as such.
- Before creating the tag, verify the documentation on the exact commit being released. After publishing, check that the GitHub release has notes and that its guide links use the release tag.
