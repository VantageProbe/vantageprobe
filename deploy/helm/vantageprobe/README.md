# VantageProbe Helm chart

Installs the VantageProbe control plane, agents, or both. The documentation is [docs/kubernetes.md](../../../docs/kubernetes.md); this page is the short version.

```sh
helm install vantageprobe oci://ghcr.io/vantageprobe/charts/vantageprobe --version <release> \
  --namespace vantageprobe --create-namespace -f values.yaml
```

Example values for the three common shapes are in [`ci/`](ci):

| File | Shape |
|---|---|
| [`evaluation-values.yaml`](ci/evaluation-values.yaml) | A control plane with its own Postgres and one agent, to try VantageProbe out |
| [`production-values.yaml`](ci/production-values.yaml) | Three replicas, an ingress, an existing database and object store, secrets kept elsewhere |
| [`agent-only-values.yaml`](ci/agent-only-values.yaml) | Agents in a remote cluster that report to a control plane running elsewhere |

`helm show values` lists every setting. `values.schema.json` rejects unknown names and wrong types, and the templates refuse combinations that cannot work.

## Working on the chart

```sh
helm lint . -f ci/evaluation-values.yaml --strict
pip install pyyaml && python3 ../test_chart.py     # renders the chart and checks the objects and the refusals
```
