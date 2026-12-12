# Prina site deploy

The GitHub Action that hands a site build to [Prina Cloud](https://prina.app).

A Prina Cloud site keeps its code in your own repository and is built by your own GitHub Actions. This action runs
at the two ends of that build:

- **`phase: start`** — asks GitHub for the run's identity token (OIDC), shows it to Prina Cloud and gets back the
  deployment id, the commit to build, the values the build reads (`PRINA_URL`, `PRINA_WORKSPACE`, …) and where to
  upload the result.
- **`phase: finish`** — packs the build output, uploads it and tells Prina Cloud how the build went. Prina checks
  the output and puts it on a preview address.

No secret is stored in your repository: the identity token is minted per run by GitHub and says which repository,
commit and branch the run belongs to. The action has no dependencies — Node's own modules only.

## Usage

Prina Cloud's starters already contain this workflow (`.github/workflows/prina-site.yml`). In short:

```yaml
permissions:
  id-token: write
  contents: read

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - id: prina
        uses: humanetools/prina-site-deploy@v1
        with:
          phase: start
          deployment: ${{ inputs.deployment }}
      - uses: actions/checkout@v4
        with:
          ref: ${{ steps.prina.outputs.commit }}
      # … install and build …
      - uses: humanetools/prina-site-deploy@v1
        if: always()
        with:
          phase: finish
          deployment: ${{ steps.prina.outputs.deployment }}
          status: ${{ job.status }}
          output: dist
```

See `action.yml` for every input.

## License

Apache-2.0
