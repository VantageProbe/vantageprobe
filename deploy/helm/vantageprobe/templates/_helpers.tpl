{{/* Names */}}
{{- define "vantageprobe.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "vantageprobe.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "vantageprobe.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels. Call with a dict: root (the top-level context) and component. */}}
{{- define "vantageprobe.selectorLabels" -}}
app.kubernetes.io/name: {{ include "vantageprobe.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "vantageprobe.labels" -}}
{{ include "vantageprobe.selectorLabels" . }}
helm.sh/chart: {{ include "vantageprobe.chart" .root }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/version: {{ .root.Values.image.tag | default .root.Chart.AppVersion | quote }}
{{- end -}}

{{- define "vantageprobe.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "vantageprobe.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* ghcr.io/<owner>/vantageprobe-<component>:<tag>. Call with a dict: root and component. */}}
{{- define "vantageprobe.image" -}}
{{- printf "%s/%s/vantageprobe-%s:%s" .root.Values.image.registry .root.Values.image.owner .component (.root.Values.image.tag | default .root.Chart.AppVersion) -}}
{{- end -}}

{{/* The Secret that holds the control plane's sensitive settings. */}}
{{- define "vantageprobe.secretName" -}}
{{- default (include "vantageprobe.fullname" .) .Values.existingSecret -}}
{{- end -}}

{{/* Where agents reach the control plane. */}}
{{- define "vantageprobe.controlUrl" -}}
{{- if .Values.agentDefaults.controlUrl -}}
{{- .Values.agentDefaults.controlUrl -}}
{{- else -}}
{{- printf "http://%s-controlplane:%d" (include "vantageprobe.fullname" .) (int .Values.service.port) -}}
{{- end -}}
{{- end -}}

{{/* The sensitive settings that are set, as a dict: from secrets, plus the database address when the chart runs Postgres. */}}
{{- define "vantageprobe.secretData" -}}
{{- $out := dict -}}
{{- range $k, $v := .Values.secrets -}}
{{- if $v }}{{- $_ := set $out $k (toString $v) -}}{{- end -}}
{{- end -}}
{{- if .Values.postgresql.enabled -}}
{{- $a := .Values.postgresql.auth -}}
{{- $_ := set $out "DATABASE_URL" (printf "postgresql://%s:%s@%s-postgresql:5432/%s" (urlquery $a.username | replace "+" "%20") (urlquery $a.password | replace "+" "%20") (include "vantageprobe.fullname" .) $a.database) -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{/* Stops the render with a reason when the values cannot make a working installation. */}}
{{- define "vantageprobe.validate" -}}
{{- $cp := .Values.controlplane -}}
{{- $cfg := .Values.config -}}
{{- if $cp.enabled -}}
  {{- if and (not .Values.existingSecret) (not .Values.postgresql.enabled) (not .Values.secrets.DATABASE_URL) -}}
    {{- fail "VantageProbe needs a database: set secrets.DATABASE_URL, set existingSecret (with a DATABASE_URL key), or set postgresql.enabled=true to try it out with a single Postgres." -}}
  {{- end -}}
  {{- if and .Values.postgresql.enabled .Values.secrets.DATABASE_URL -}}
    {{- fail "Both postgresql.enabled and secrets.DATABASE_URL are set: choose the database the control plane uses." -}}
  {{- end -}}
  {{- if and .Values.postgresql.enabled (not .Values.postgresql.auth.password) -}}
    {{- fail "postgresql.auth.password is required with postgresql.enabled." -}}
  {{- end -}}
  {{- $mode := default "basic" $cfg.AUTH_MODE -}}
  {{- if not (has $mode (list "basic" "header")) -}}
    {{- fail (printf "config.AUTH_MODE is basic or header, not %q." $mode) -}}
  {{- end -}}
  {{- if and (eq $mode "basic") (not .Values.existingSecret) -}}
    {{- if not .Values.secrets.ADMIN_PASSWORD -}}
      {{- fail "secrets.ADMIN_PASSWORD is required with AUTH_MODE=basic (or set existingSecret with an ADMIN_PASSWORD key)." -}}
    {{- end -}}
    {{- if lt (len .Values.secrets.ADMIN_PASSWORD) 8 -}}
      {{- fail "secrets.ADMIN_PASSWORD must be at least 8 characters." -}}
    {{- end -}}
  {{- end -}}
  {{- if and (eq $mode "header") (not .Values.existingSecret) (not .Values.secrets.AUTH_PROXY_SECRET) -}}
    {{- fail "secrets.AUTH_PROXY_SECRET is required with AUTH_MODE=header." -}}
  {{- end -}}
  {{- if and .Values.secrets.SECRETS_KEY (not (regexMatch "^[0-9a-fA-F]{64}$" .Values.secrets.SECRETS_KEY)) -}}
    {{- fail "secrets.SECRETS_KEY is 64 hexadecimal characters (openssl rand -hex 32)." -}}
  {{- end -}}
  {{- if and $cfg.S3_ENDPOINT (not $cfg.S3_BUCKET) -}}
    {{- fail "config.S3_BUCKET is required with config.S3_ENDPOINT." -}}
  {{- end -}}
  {{- if gt (int $cp.replicas) 1 -}}
    {{- if not $cfg.S3_ENDPOINT -}}
      {{- fail "More than one control plane replica needs evidence in an object store: set config.S3_ENDPOINT and config.S3_BUCKET (and secrets.S3_ACCESS_KEY, secrets.S3_SECRET_KEY)." -}}
    {{- end -}}
    {{- if and (not .Values.persistence.data.existingClaim) (not (eq .Values.persistence.data.accessMode "ReadWriteMany")) -}}
      {{- fail "More than one control plane replica shares the tests repository: set persistence.data.accessMode=ReadWriteMany (or persistence.data.existingClaim)." -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- $seen := dict -}}
{{- range $i, $a := .Values.agents -}}
  {{- if not $a.name -}}
    {{- fail (printf "agents[%d] needs a name." $i) -}}
  {{- end -}}
  {{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$" $a.name) -}}
    {{- fail (printf "agents[%d].name %q must be lower case letters, digits and dashes (at most 40)." $i $a.name) -}}
  {{- end -}}
  {{- if hasKey $seen $a.name -}}
    {{- fail (printf "Two agents are named %q: each needs its own name and token." $a.name) -}}
  {{- end -}}
  {{- $_ := set $seen $a.name true -}}
  {{- if and (not $a.token) (not $a.tokenSecret) -}}
    {{- fail (printf "agents[%d] (%s) needs token or tokenSecret: the token is what makes it an agent." $i $a.name) -}}
  {{- end -}}
  {{- if and $a.tokenSecret (not (and $a.tokenSecret.name $a.tokenSecret.key)) -}}
    {{- fail (printf "agents[%d].tokenSecret needs a name and a key." $i) -}}
  {{- end -}}
{{- end -}}
{{- if and (gt (len .Values.agents) 0) (not .Values.controlplane.enabled) (not .Values.agentDefaults.controlUrl) -}}
  {{- fail "Agents without a control plane in this release need agentDefaults.controlUrl: the address of the control plane they report to." -}}
{{- end -}}
{{- end -}}
