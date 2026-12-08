# Contributing to forecast-fork

Thanks for your interest. Bug reports, ideas, docs fixes and code are all welcome, and you don't need to be an MCP expert to help.

## Ways to help

- **Pick an issue.** Issues labelled `good first issue` are small and self-contained; `help wanted` ones are bigger. Comment on the issue first so two people don't build the same thing.
- **Report a bug.** Open an issue with what you ran, what you expected, and what happened. Include the location you tried, since results depend on it.
- **Suggest an idea.** Open an issue describing the problem it solves before writing a lot of code.

## Setup

You need a recent Node.js LTS release.

```bash
git clone https://github.com/kadharmfn/forecast-fork.git
cd forecast-fork
npm install
cp .env.example .env   # then fill in the keys described in the file
```

The fastest check that everything works, without Amazon Bedrock:

```bash
npm run smoke:weather -- "Chennai, India"
```

That still needs a Google Maps API key with the Geocoding API enabled. The full pipeline (`npm run smoke`) also needs Bedrock access; see `.env.example` for the two ways to authenticate.

Before opening a pull request:

```bash
npm run typecheck
```

## Pull requests

- Keep each pull request to one change, and link the issue it closes.
- Explain what you changed and how you checked it (which smoke test or demo you ran, and for which location).
- Don't commit `.env` or any keys.

## Code of conduct

Be kind and assume good intent. Harassment or personal attacks aren't tolerated; the maintainer may remove comments or block accounts that cross that line.

## License

By contributing, you agree that your contributions are licensed under the MIT License.
