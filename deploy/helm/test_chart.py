#!/usr/bin/env python3
"""Renders the chart with helm and checks what comes out.

A chart can lint cleanly and still produce objects a cluster would reject or that do not belong together:
a Service whose selector matches no pod, a volume that is mounted but never defined, a Secret that is read
but never created. These tests render the example values files and a set of variations and assert the
relationships between the objects, and that every combination of settings that cannot work is refused with
a message that says what to change.

    HELM=/path/to/helm python3 deploy/helm/test_chart.py        (needs PyYAML)
"""

import copy
import os
import subprocess
import unittest
from pathlib import Path

import yaml

CHART = Path(__file__).resolve().parent / "vantageprobe"
HELM = os.environ.get("HELM", "helm")
KUBE = "1.31.0"

BASE = {
    "secrets": {"ADMIN_PASSWORD": "longenough1"},
    "postgresql": {"enabled": True, "auth": {"password": "pw"}},
}


def merge(a, b):
    out = copy.deepcopy(a)
    for k, v in b.items():
        out[k] = merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else copy.deepcopy(v)
    return out


def helm_template(values=None, file=None):
    cmd = [HELM, "template", "t", str(CHART), "--kube-version", KUBE, "--namespace", "ns"]
    if file:
        cmd += ["-f", str(file)]
    stdin = None
    if values is not None:
        cmd += ["-f", "-"]
        stdin = yaml.safe_dump(values)
    return subprocess.run(cmd, input=stdin, capture_output=True, text=True)


def render(values=None, file=None):
    done = helm_template(values, file)
    assert done.returncode == 0, done.stderr
    return [d for d in yaml.safe_load_all(done.stdout) if d]


def of_kind(objs, kind):
    return [o for o in objs if o["kind"] == kind]


def named(objs, kind, name):
    found = [o for o in of_kind(objs, kind) if o["metadata"]["name"] == name]
    assert len(found) == 1, f"{kind}/{name}: {len(found)} found in {[o['metadata']['name'] for o in of_kind(objs, kind)]}"
    return found[0]


def pod_specs(objs):
    for o in objs:
        if o["kind"] in ("Deployment", "StatefulSet"):
            yield o, o["spec"]["template"]
        elif o["kind"] == "Pod":
            yield o, o


class Relationships(unittest.TestCase):
    """What must hold for any rendering, whatever the values."""

    SCENARIOS = {
        "evaluation": dict(file=CHART / "ci" / "evaluation-values.yaml"),
        "production": dict(file=CHART / "ci" / "production-values.yaml"),
        "agent only": dict(file=CHART / "ci" / "agent-only-values.yaml"),
        "defaults plus the required": dict(values=BASE),
    }

    def each(self):
        return [(label, render(**args)) for label, args in self.SCENARIOS.items()]

    def test_every_object_is_labelled_and_in_one_release(self):
        for label, objs in self.each():
            with self.subTest(label):
                for o in objs:
                    labels = o["metadata"].get("labels", {})
                    if o["kind"] == "Pod":  # the test pod
                        continue
                    self.assertEqual(labels.get("app.kubernetes.io/instance"), "t", o["metadata"]["name"])
                    self.assertIn("helm.sh/chart", labels, o["metadata"]["name"])

    def test_a_deployment_selects_the_pods_it_makes(self):
        for label, objs in self.each():
            with self.subTest(label):
                for o in of_kind(objs, "Deployment") + of_kind(objs, "StatefulSet"):
                    want = o["spec"]["selector"]["matchLabels"]
                    have = o["spec"]["template"]["metadata"]["labels"]
                    for k, v in want.items():
                        self.assertEqual(have.get(k), v, f"{o['metadata']['name']}: {k}")

    def test_a_service_selects_pods_that_exist_and_names_a_port_they_open(self):
        for label, objs in self.each():
            with self.subTest(label):
                for svc in of_kind(objs, "Service"):
                    sel = svc["spec"]["selector"]
                    owners = [
                        tpl
                        for _, tpl in pod_specs(objs)
                        if all(tpl["metadata"].get("labels", {}).get(k) == v for k, v in sel.items())
                    ]
                    self.assertTrue(owners, f"{svc['metadata']['name']} selects no pod")
                    opened = {p["name"] for c in owners[0]["spec"]["containers"] for p in c.get("ports", [])}
                    for port in svc["spec"]["ports"]:
                        self.assertIn(port["targetPort"], opened, svc["metadata"]["name"])

    def test_every_mounted_volume_is_defined_and_every_claim_exists(self):
        for label, objs in self.each():
            with self.subTest(label):
                claims = {o["metadata"]["name"] for o in of_kind(objs, "PersistentVolumeClaim")}
                for o, tpl in pod_specs(objs):
                    spec = tpl["spec"]
                    volumes = {v["name"]: v for v in spec.get("volumes", [])}
                for t in o.get("spec", {}).get("volumeClaimTemplates", []):
                    volumes[t["metadata"]["name"]] = t
                    for c in spec["containers"]:
                        for m in c.get("volumeMounts", []):
                            self.assertIn(m["name"], volumes, f"{o['metadata']['name']} mounts {m['name']}")
                    for v in volumes.values():
                        claim = v.get("persistentVolumeClaim", {}).get("claimName")
                        if claim:
                            self.assertIn(claim, claims | {"shared-claim"}, f"{o['metadata']['name']} uses claim {claim}")

    def test_every_secret_a_pod_reads_is_created_here_or_named_by_the_values(self):
        external = {"vantageprobe-secrets", "vantageprobe-agent-tokens"}
        for label, objs in self.each():
            with self.subTest(label):
                secrets = {o["metadata"]["name"]: o for o in of_kind(objs, "Secret")}
                for o, tpl in pod_specs(objs):
                    for c in tpl["spec"]["containers"]:
                        refs = [(e["valueFrom"]["secretKeyRef"]["name"], e["valueFrom"]["secretKeyRef"]["key"])
                                for e in c.get("env", []) if "secretKeyRef" in e.get("valueFrom", {})]
                        refs += [(f["secretRef"]["name"], None) for f in c.get("envFrom", []) if "secretRef" in f]
                        for name, key in refs:
                            if name in external:
                                continue
                            self.assertIn(name, secrets, f"{o['metadata']['name']} reads Secret {name}")
                            if key:
                                self.assertIn(key, secrets[name]["stringData"], f"{name} has no key {key}")

    def test_no_secret_value_reaches_the_config_map_or_an_environment_value(self):
        for label, objs in self.each():
            with self.subTest(label):
                text = yaml.safe_dump([o for o in objs if o["kind"] in ("ConfigMap", "Deployment", "StatefulSet")])
                for secret in ("longenough1", "change-me-please", "syn_evaluation_token", "syn_frankfurt_token", "not-for-production"):
                    self.assertNotIn(secret, text)

    def test_pods_run_unprivileged_with_no_token_unless_they_need_a_capability(self):
        for label, objs in self.each():
            with self.subTest(label):
                for o, tpl in pod_specs(objs):
                    spec = tpl["spec"]
                    self.assertIs(spec.get("automountServiceAccountToken"), False, o["metadata"]["name"])
                    for c in spec["containers"] + spec.get("initContainers", []):
                        sc = c.get("securityContext", {})
                        if o["kind"] == "StatefulSet":
                            continue  # the database image starts as root to prepare its folder, then drops to its own user
                        added = sc.get("capabilities", {}).get("add", [])
                        # The agent gains NET_RAW from a file capability on its own program, which needs escalation allowed; nothing
                        # else in its image has a capability or a setuid bit, and every other capability is dropped.
                        escalates = c["name"] == "agent" and added == ["NET_RAW"]
                        self.assertIs(sc.get("allowPrivilegeEscalation"), escalates, f"{o['metadata']['name']}/{c['name']}")
                        self.assertFalse(sc.get("privileged"))
                        self.assertLessEqual(set(added), {"NET_RAW"}, f"{o['metadata']['name']} adds {added}")
                        if c["name"] == "agent":
                            self.assertIs(sc.get("runAsNonRoot"), True)
                            self.assertEqual(sc["capabilities"]["drop"], ["ALL"])


class NetworkPolicyTests(unittest.TestCase):
    def test_off_by_default(self):
        self.assertEqual(of_kind(render(values=BASE), "NetworkPolicy"), [])

    def test_database_only_accepts_the_control_plane(self):
        objs = render(values=merge(BASE, {"networkPolicy": {"enabled": True}}))
        np = named(objs, "NetworkPolicy", "t-vantageprobe-postgresql")
        db = named(objs, "StatefulSet", "t-vantageprobe-postgresql")
        cp = named(objs, "Deployment", "t-vantageprobe-controlplane")
        self.assertEqual(np["spec"]["podSelector"]["matchLabels"], db["spec"]["template"]["metadata"]["labels"] | np["spec"]["podSelector"]["matchLabels"])
        src = np["spec"]["ingress"][0]["from"][0]["podSelector"]["matchLabels"]
        for k, v in src.items():
            self.assertEqual(cp["spec"]["template"]["metadata"]["labels"][k], v)


    def test_control_plane_cannot_reach_the_metadata_address(self):
        objs = render(values=merge(BASE, {"networkPolicy": {"enabled": True}}))
        np = named(objs, "NetworkPolicy", "t-vantageprobe-controlplane-egress")
        self.assertEqual(np["spec"]["policyTypes"], ["Egress"])
        blocks = [t["ipBlock"] for t in np["spec"]["egress"][0]["to"]]
        self.assertIn("169.254.0.0/16", blocks[0]["except"])
        self.assertIn("fd00:ec2::254/128", blocks[1]["except"])
        off = render(values=merge(BASE, {"networkPolicy": {"enabled": True, "blockMetadata": False}}))
        self.assertEqual([o["metadata"]["name"] for o in of_kind(off, "NetworkPolicy")], ["t-vantageprobe-postgresql"])


class ControlPlane(unittest.TestCase):
    def test_one_replica_stops_before_the_next_starts_and_has_no_budget(self):
        objs = render(values=BASE)
        dep = named(objs, "Deployment", "t-vantageprobe-controlplane")
        self.assertEqual(dep["spec"]["replicas"], 1)
        self.assertEqual(dep["spec"]["strategy"]["type"], "Recreate")
        self.assertEqual(of_kind(objs, "PodDisruptionBudget"), [])

    def test_several_replicas_roll_without_losing_capacity_and_have_a_budget(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        dep = named(objs, "Deployment", "t-vantageprobe-controlplane")
        self.assertEqual(dep["spec"]["replicas"], 3)
        self.assertEqual(dep["spec"]["strategy"]["rollingUpdate"], {"maxUnavailable": 0, "maxSurge": 1})
        pdb = named(objs, "PodDisruptionBudget", "t-vantageprobe-controlplane")
        self.assertEqual(pdb["spec"]["minAvailable"], 1)
        self.assertEqual(dep["spec"]["template"]["spec"]["topologySpreadConstraints"][0]["maxSkew"], 1)

    def test_with_an_object_store_there_is_no_evidence_volume(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        claims = [o["metadata"]["name"] for o in of_kind(objs, "PersistentVolumeClaim")]
        self.assertEqual(claims, ["t-vantageprobe-data"])
        data = named(objs, "PersistentVolumeClaim", "t-vantageprobe-data")
        self.assertEqual(data["spec"]["accessModes"], ["ReadWriteMany"])
        self.assertEqual(data["spec"]["storageClassName"], "shared")

    def test_volumes_with_data_in_them_survive_an_uninstall(self):
        for pvc in of_kind(render(values=BASE), "PersistentVolumeClaim"):
            self.assertEqual(pvc["metadata"]["annotations"]["helm.sh/resource-policy"], "keep")

    def test_probes_use_the_endpoints_that_mean_alive_and_ready(self):
        c = named(render(values=BASE), "Deployment", "t-vantageprobe-controlplane")["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual(c["livenessProbe"]["httpGet"]["path"], "/healthz")
        self.assertEqual(c["startupProbe"]["httpGet"]["path"], "/healthz")
        self.assertEqual(c["readinessProbe"]["httpGet"]["path"], "/readyz")

    def test_an_existing_secret_is_used_as_it_is(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        self.assertEqual([o["metadata"]["name"] for o in of_kind(objs, "Secret")], [])
        env = named(objs, "Deployment", "t-vantageprobe-controlplane")["spec"]["template"]["spec"]["containers"][0]["envFrom"]
        self.assertIn({"secretRef": {"name": "vantageprobe-secrets"}}, env)

    def test_the_bundled_database_address_is_built_with_the_password_escaped(self):
        objs = render(values=merge(BASE, {"postgresql": {"auth": {"password": "p@ss/w+rd:1"}}}))
        url = named(objs, "Secret", "t-vantageprobe")["stringData"]["DATABASE_URL"]
        self.assertEqual(url, "postgresql://vantageprobe:p%40ss%2Fw%2Brd%3A1@t-vantageprobe-postgresql:5432/vantageprobe")

    def test_the_pod_restarts_when_its_settings_change(self):
        def sums(values):
            ann = named(render(values=values), "Deployment", "t-vantageprobe-controlplane")["spec"]["template"]["metadata"]["annotations"]
            return ann["checksum/config"], ann["checksum/secret"]

        config0, secret0 = sums(BASE)
        config1, secret1 = sums(merge(BASE, {"config": {"LOG_LEVEL": "debug"}}))
        config2, secret2 = sums(merge(BASE, {"secrets": {"METRICS_TOKEN": "x"}}))
        self.assertNotEqual(config0, config1)
        self.assertEqual(secret0, secret1)
        self.assertEqual(config0, config2)
        self.assertNotEqual(secret0, secret2)

    def test_the_database_is_waited_for_only_when_the_chart_runs_it(self):
        with_pg = named(render(values=BASE), "Deployment", "t-vantageprobe-controlplane")["spec"]["template"]["spec"]
        self.assertEqual(with_pg["initContainers"][0]["name"], "wait-for-database")
        external = merge(BASE, {"postgresql": {"enabled": False}, "secrets": {"DATABASE_URL": "postgresql://u:p@db/x"}})
        without = named(render(values=external), "Deployment", "t-vantageprobe-controlplane")["spec"]["template"]["spec"]
        self.assertNotIn("initContainers", without)
        self.assertEqual(of_kind(render(values=external), "StatefulSet"), [])

    def test_an_owner_connection_for_migrations_reaches_the_secret_only_when_given(self):
        plain = named(render(values=BASE), "Secret", "t-vantageprobe")["stringData"]
        self.assertNotIn("DATABASE_ADMIN_URL", plain)
        split = merge(BASE, {"postgresql": {"enabled": False}, "secrets": {"DATABASE_URL": "postgresql://rt@db/x", "DATABASE_ADMIN_URL": "postgresql://owner@db/x"}})
        data = named(render(values=split), "Secret", "t-vantageprobe")["stringData"]
        self.assertEqual(data["DATABASE_ADMIN_URL"], "postgresql://owner@db/x")
        self.assertEqual(data["DATABASE_URL"], "postgresql://rt@db/x")

    def test_the_ingress_reaches_the_service_by_port_name(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        ing = named(objs, "Ingress", "t-vantageprobe")
        backend = ing["spec"]["rules"][0]["http"]["paths"][0]["backend"]["service"]
        self.assertEqual(backend, {"name": "t-vantageprobe-controlplane", "port": {"name": "http"}})
        self.assertEqual(ing["spec"]["ingressClassName"], "nginx")
        self.assertEqual(ing["spec"]["tls"][0]["secretName"], "vantageprobe-tls")


class Agents(unittest.TestCase):
    def test_each_agent_is_one_pod_that_is_replaced_not_overlapped(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        names = sorted(o["metadata"]["name"] for o in of_kind(objs, "Deployment") if "agent" in o["metadata"]["name"])
        self.assertEqual(names, ["t-vantageprobe-agent-edge", "t-vantageprobe-agent-hq"])
        for n in names:
            dep = named(objs, "Deployment", n)
            self.assertEqual(dep["spec"]["replicas"], 1)
            self.assertEqual(dep["spec"]["strategy"]["type"], "Recreate")

    def test_agents_of_one_release_do_not_select_each_others_pods(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        hq = named(objs, "Deployment", "t-vantageprobe-agent-hq")["spec"]["selector"]["matchLabels"]
        edge_labels = named(objs, "Deployment", "t-vantageprobe-agent-edge")["spec"]["template"]["metadata"]["labels"]
        self.assertNotEqual(hq["vantageprobe.io/agent"], edge_labels["vantageprobe.io/agent"])

    def test_an_agent_has_its_own_identity_and_reaches_the_release_control_plane(self):
        objs = render(file=CHART / "ci" / "evaluation-values.yaml")
        c = named(objs, "Deployment", "t-vantageprobe-agent-cluster")["spec"]["template"]["spec"]["containers"][0]
        env = {e["name"]: e for e in c["env"]}
        self.assertEqual(env["CONTROL_URL"]["value"], "http://t-vantageprobe-controlplane:8080")
        self.assertEqual(env["AGENT_NAME"]["value"], "cluster")
        self.assertEqual(env["AGENT_SITE"]["value"], "lab")
        self.assertEqual(env["AGENT_TOKEN"]["valueFrom"]["secretKeyRef"], {"name": "t-vantageprobe-agents", "key": "cluster"})

    def test_a_token_kept_elsewhere_is_referenced_not_copied(self):
        objs = render(file=CHART / "ci" / "production-values.yaml")
        self.assertEqual([o for o in of_kind(objs, "Secret") if o["metadata"]["name"].endswith("-agents")], [])
        env = {e["name"]: e for e in named(objs, "Deployment", "t-vantageprobe-agent-edge")["spec"]["template"]["spec"]["containers"][0]["env"]}
        self.assertEqual(env["AGENT_TOKEN"]["valueFrom"]["secretKeyRef"], {"name": "vantageprobe-agent-tokens", "key": "edge"})
        self.assertEqual(env["BROWSER_SLOTS"]["value"], "4")

    def test_an_agent_can_open_raw_sockets_and_has_room_for_a_browser(self):
        spec = named(render(file=CHART / "ci" / "evaluation-values.yaml"), "Deployment", "t-vantageprobe-agent-cluster")["spec"]["template"]["spec"]
        self.assertEqual(spec["containers"][0]["securityContext"]["capabilities"]["add"], ["NET_RAW"])
        shm = next(v for v in spec["volumes"] if v["name"] == "shm")
        self.assertEqual(shm["emptyDir"]["medium"], "Memory")

    def test_raw_sockets_can_be_withheld(self):
        values = merge(BASE, {"agents": [{"name": "a", "token": "t"}], "agentDefaults": {"netRaw": False}})
        c = named(render(values=values), "Deployment", "t-vantageprobe-agent-a")["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual(c["securityContext"]["capabilities"], {"drop": ["ALL"]})
        self.assertIs(c["securityContext"]["allowPrivilegeEscalation"], False)

    def test_the_browser_sandbox_and_seccomp_profile_are_passed_through(self):
        values = merge(BASE, {"agents": [{"name": "a", "token": "t"}], "agentDefaults": {"browserSandbox": "on", "testIsolation": "on", "seccompProfile": {"type": "Localhost", "localhostProfile": "vantageprobe/agent-seccomp.json"}}})
        c = named(render(values=values), "Deployment", "t-vantageprobe-agent-a")["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual({e["name"]: e.get("value") for e in c["env"]}["BROWSER_SANDBOX"], "on")
        self.assertEqual({e["name"]: e.get("value") for e in c["env"]}["TEST_ISOLATION"], "on")
        self.assertEqual(c["securityContext"]["seccompProfile"], {"type": "Localhost", "localhostProfile": "vantageprobe/agent-seccomp.json"})

    def test_the_agent_only_install_has_no_control_plane_parts(self):
        objs = render(file=CHART / "ci" / "agent-only-values.yaml")
        self.assertEqual(sorted(o["kind"] for o in objs), ["Deployment", "Secret", "ServiceAccount"])
        env = {e["name"]: e for e in objs[[o["kind"] for o in objs].index("Deployment")]["spec"]["template"]["spec"]["containers"][0]["env"]}
        self.assertEqual(env["CONTROL_URL"]["value"], "https://vantageprobe.example.com")

    def test_readiness_follows_the_control_plane_but_liveness_does_not(self):
        c = named(render(file=CHART / "ci" / "evaluation-values.yaml"), "Deployment", "t-vantageprobe-agent-cluster")["spec"]["template"]["spec"]["containers"][0]
        self.assertEqual(c["readinessProbe"]["exec"]["command"], ["agent", "healthcheck"])
        self.assertNotIn("livenessProbe", c)


class Refusals(unittest.TestCase):
    """A combination that cannot work is refused when the chart is rendered, with the setting to change."""

    def refused(self, values, *messages):
        """The chart must refuse these values with one of the messages (Helm versions word schema errors differently)."""
        done = helm_template(values)
        self.assertNotEqual(done.returncode, 0, "the chart rendered")
        self.assertTrue(any(m in done.stderr for m in messages), f"none of {messages!r} in {done.stderr!r}")

    def test_no_database(self):
        self.refused({"secrets": {"ADMIN_PASSWORD": "longenough1"}}, "needs a database")

    def test_two_databases(self):
        self.refused(merge(BASE, {"secrets": {"DATABASE_URL": "postgresql://x"}}), "choose the database")

    def test_bundled_database_without_a_password(self):
        self.refused({"secrets": {"ADMIN_PASSWORD": "longenough1"}, "postgresql": {"enabled": True}}, "postgresql.auth.password is required")

    def test_no_administrator_password(self):
        self.refused({"postgresql": BASE["postgresql"]}, "secrets.ADMIN_PASSWORD is required")

    def test_a_short_administrator_password(self):
        self.refused(merge(BASE, {"secrets": {"ADMIN_PASSWORD": "short"}}), "at least 8 characters")

    def test_header_sign_in_without_the_proxy_secret(self):
        self.refused(merge(BASE, {"config": {"AUTH_MODE": "header"}}), "AUTH_PROXY_SECRET is required")

    def test_an_unknown_sign_in_mode(self):
        self.refused(merge(BASE, {"config": {"AUTH_MODE": "magic"}}), "basic or header")

    def test_a_secrets_key_of_the_wrong_shape(self):
        self.refused(merge(BASE, {"secrets": {"SECRETS_KEY": "abc"}}), "64 hexadecimal characters")

    def test_an_endpoint_without_a_bucket(self):
        self.refused(merge(BASE, {"config": {"S3_ENDPOINT": "https://s3"}}), "S3_BUCKET is required")

    def test_several_replicas_need_an_object_store(self):
        self.refused(merge(BASE, {"controlplane": {"replicas": 2}}), "needs evidence in an object store")

    def test_several_replicas_need_a_volume_they_can_share(self):
        values = merge(BASE, {"controlplane": {"replicas": 2}, "config": {"S3_ENDPOINT": "https://s3", "S3_BUCKET": "b"}})
        self.refused(values, "ReadWriteMany")

    def test_an_agent_without_a_name(self):
        self.refused(merge(BASE, {"agents": [{"token": "t"}]}), "name is required", "missing property 'name'")

    def test_an_agent_name_that_is_not_a_dns_label(self):
        self.refused(merge(BASE, {"agents": [{"name": "Dallas DC", "token": "t"}]}), "lower case letters, digits and dashes")

    def test_an_agent_without_a_token(self):
        self.refused(merge(BASE, {"agents": [{"name": "a"}]}), "needs token or tokenSecret")

    def test_two_agents_with_one_name(self):
        self.refused(merge(BASE, {"agents": [{"name": "a", "token": "1"}, {"name": "a", "token": "2"}]}), "Two agents are named")

    def test_a_token_secret_without_a_key(self):
        self.refused(merge(BASE, {"agents": [{"name": "a", "tokenSecret": {"name": "s"}}]}), "needs a name and a key")

    def test_agents_with_no_control_plane_to_report_to(self):
        self.refused({"controlplane": {"enabled": False}, "agents": [{"name": "a", "token": "t"}]}, "agentDefaults.controlUrl")

    def test_a_misspelt_setting(self):
        self.refused(merge(BASE, {"controlplane": {"replica": 2}}), "Additional property replica is not allowed", "additional properties 'replica' not allowed")

    def test_a_secret_the_chart_does_not_know(self):
        self.refused(merge(BASE, {"secrets": {"SECRET_KEY": "x"}}), "Additional property SECRET_KEY is not allowed", "additional properties 'SECRET_KEY' not allowed")


if __name__ == "__main__":
    unittest.main(verbosity=1)
