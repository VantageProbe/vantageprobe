package provider

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/boolplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/float64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/float64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ---------------------------------------------------------------- small helpers shared by these resources

var (
	idAttr  = schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}}
	replStr = []planmodifier.String{stringplanmodifier.RequiresReplace()}
)

func strOrNull(v any) types.String {
	if s, ok := v.(string); ok && s != "" {
		return types.StringValue(s)
	}
	return types.StringNull()
}
func optStr(s types.String) any {
	if s.IsNull() || s.IsUnknown() || s.ValueString() == "" {
		return nil
	}
	return s.ValueString()
}
func optInt(i types.Int64) any {
	if i.IsNull() || i.IsUnknown() {
		return nil
	}
	return i.ValueInt64()
}
func intOrNull(v any) types.Int64 {
	if f, ok := v.(float64); ok {
		return types.Int64Value(int64(f))
	}
	return types.Int64Null()
}
func importID(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
func fail(d *diag.Diagnostics, what string, err error) { d.AddError(what, err.Error()) }

// ---------------------------------------------------------------- vantageprobe_alert_channel

type alertChannelResource struct{ c *Client }

func NewAlertChannelResource() resource.Resource { return &alertChannelResource{} }

type alertChannelModel struct {
	ID         types.String `tfsdk:"id"`
	Name       types.String `tfsdk:"name"`
	Kind       types.String `tfsdk:"kind"`
	URL        types.String `tfsdk:"url"`
	Recipients types.String `tfsdk:"recipients"`
	SignSecret types.String `tfsdk:"sign_secret"`
}

func (r *alertChannelResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_alert_channel"
}
func (r *alertChannelResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Where alerts go: slack, teams, webhook, email, pagerduty or opsgenie.",
		Attributes: map[string]schema.Attribute{
			"id":          idAttr,
			"name":        schema.StringAttribute{Required: true},
			"kind":        schema.StringAttribute{Required: true, Description: "slack, teams, webhook, email, sms, pagerduty or opsgenie. What a channel sends (templates, headers, authentication) is edited in the interface or sent as `settings` through the API; Terraform leaves it as it is."},
			"url":         schema.StringAttribute{Optional: true, Sensitive: true, Description: "Webhook URL, or the PagerDuty routing key or Opsgenie API key. May be {{secret.NAME}}. A credential: it is never read back, so changes made outside Terraform are not detected."},
			"recipients":  schema.StringAttribute{Optional: true, Description: "Email recipients or SMS phone numbers (with country code), comma separated (up to 20)."},
			"sign_secret": schema.StringAttribute{Optional: true, Description: "Webhooks only: the name of a team secret used to sign each request."},
		},
	}
}
func (r *alertChannelResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (m alertChannelModel) body() map[string]any {
	return map[string]any{"name": m.Name.ValueString(), "kind": m.Kind.ValueString(), "url": m.URL.ValueString(), "recipients": m.Recipients.ValueString(), "sign_secret": m.SignSecret.ValueString()}
}
func (r *alertChannelResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m alertChannelModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.create(ctx, "/alerts/channels", m.body())
	if err != nil {
		fail(&resp.Diagnostics, "Creating the alert channel failed", err)
		return
	}
	m.ID = types.StringValue(id)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *alertChannelResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m alertChannelModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var got map[string]any
	if err := r.c.get(ctx, "/alerts/channels/"+m.ID.ValueString(), &got); err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		fail(&resp.Diagnostics, "Reading the alert channel failed", err)
		return
	}
	m.Name, m.Kind, m.SignSecret = types.StringValue(fmt.Sprint(got["name"])), types.StringValue(fmt.Sprint(got["kind"])), strOrNull(got["sign_secret"])
	if m.Kind.ValueString() == "email" {
		m.Recipients = strOrNull(got["recipients"])
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *alertChannelResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m, st alertChannelModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.c.put(ctx, "/alerts/channels/"+st.ID.ValueString(), m.body()); err != nil {
		fail(&resp.Diagnostics, "Updating the alert channel failed", err)
		return
	}
	m.ID = st.ID
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *alertChannelResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m alertChannelModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/alerts/channels/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the alert channel failed", err)
	}
}
func (r *alertChannelResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}

// ---------------------------------------------------------------- vantageprobe_alert_rule

type alertRuleResource struct{ c *Client }

func NewAlertRuleResource() resource.Resource { return &alertRuleResource{} }

type alertRuleModel struct {
	ID                   types.String   `tfsdk:"id"`
	Name                 types.String   `tfsdk:"name"`
	Kind                 types.String   `tfsdk:"kind"`
	Threshold            types.Float64  `tfsdk:"threshold"`
	Consecutive          types.Int64    `tfsdk:"consecutive"`
	Check                types.String   `tfsdk:"check"`
	Channel              types.String   `tfsdk:"channel"`
	ErrorContains        types.String   `tfsdk:"error_contains"`
	RenotifyMinutes      types.Int64    `tfsdk:"renotify_minutes"`
	Severity             types.String   `tfsdk:"severity"`
	MessageTemplate      types.String   `tfsdk:"message_template"`
	EscalateChannel      types.String   `tfsdk:"escalate_channel"`
	EscalateAfterMinutes types.Int64    `tfsdk:"escalate_after_minutes"`
	MinAgents            types.Int64    `tfsdk:"min_agents"`
	Tag                  types.String   `tfsdk:"tag"`
	CheckType            types.String   `tfsdk:"check_type"`
	Description          types.String   `tfsdk:"description"`
	ExtraChannels        []types.String `tfsdk:"extra_channels"`
	Enabled              types.Bool     `tfsdk:"enabled"`
}

func (r *alertRuleResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_alert_rule"
}
func (r *alertRuleResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "When to alert. kind is consecutive_failures, duration_over_ms, dest_loss_over_pct, duration_anomaly, no_data, proxy_loss_over_pct, proxy_latency_over_ms, proxy_jitter_over_ms, jitter_over_ms, api_completion_below, api_time_over_ms, path_mtu_below, hop_count_over or ntp_offset_over_ms.",
		Attributes: map[string]schema.Attribute{
			"id":                     idAttr,
			"name":                   schema.StringAttribute{Required: true},
			"kind":                   schema.StringAttribute{Required: true},
			"threshold":              schema.Float64Attribute{Optional: true, Computed: true, Default: float64default.StaticFloat64(0), Description: "Milliseconds or percent, depending on kind; sensitivity (2 to 10) for duration_anomaly; unused for consecutive_failures."},
			"consecutive":            schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(2), Description: "How many runs in a row."},
			"check":                  schema.StringAttribute{Optional: true, Description: "Slug of one check; every check when omitted."},
			"channel":                schema.StringAttribute{Optional: true, Description: "Name of the alert channel to notify."},
			"error_contains":         schema.StringAttribute{Optional: true, Description: "For consecutive_failures: only count failures whose error contains this text."},
			"renotify_minutes":       schema.Int64Attribute{Optional: true, Description: "Remind every N minutes (5 to 10080) while it stays unacknowledged."},
			"severity":               schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("critical"), Description: "critical, error, warning or info."},
			"message_template":       schema.StringAttribute{Optional: true},
			"escalate_channel":       schema.StringAttribute{Optional: true},
			"escalate_after_minutes": schema.Int64Attribute{Optional: true},
			"min_agents":             schema.Int64Attribute{Optional: true, Description: "Fire only when at least this many locations see the problem, as one alert for the check."},
			"tag":                    schema.StringAttribute{Optional: true, Description: "Apply to every check with this tag instead of one check."},
			"check_type":             schema.StringAttribute{Optional: true, Description: "Apply to every check of this kind, such as http or browser."},
			"description":            schema.StringAttribute{Optional: true, Description: "A note shown on the alert, such as what to do."},
			"extra_channels":         schema.ListAttribute{Optional: true, ElementType: types.StringType, Description: "Names of more channels to notify as well as channel."},
			"enabled":                schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true)},
		},
	}
}
func (r *alertRuleResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (m alertRuleModel) body() map[string]any {
	return map[string]any{"name": m.Name.ValueString(), "kind": m.Kind.ValueString(), "threshold": m.Threshold.ValueFloat64(), "consecutive": m.Consecutive.ValueInt64(),
		"check": optStr(m.Check), "channel": optStr(m.Channel), "error_contains": optStr(m.ErrorContains), "renotify_minutes": optInt(m.RenotifyMinutes), "severity": m.Severity.ValueString(),
		"message_template": optStr(m.MessageTemplate), "escalate_channel": optStr(m.EscalateChannel), "escalate_after_minutes": optInt(m.EscalateAfterMinutes), "enabled": m.Enabled.ValueBool(),
		"min_agents": optInt(m.MinAgents), "tag": optStr(m.Tag), "check_type": optStr(m.CheckType), "description": optStr(m.Description), "extra_channels": m.extraChannels()}
}

func (m alertRuleModel) extraChannels() []string {
	out := []string{}
	for _, c := range m.ExtraChannels {
		out = append(out, c.ValueString())
	}
	return out
}
func (r *alertRuleResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m alertRuleModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.create(ctx, "/alerts/rules", m.body())
	if err != nil {
		fail(&resp.Diagnostics, "Creating the alert rule failed", err)
		return
	}
	m.ID = types.StringValue(id)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *alertRuleResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m alertRuleModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var g map[string]any
	if err := r.c.get(ctx, "/alerts/rules/"+m.ID.ValueString(), &g); err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		fail(&resp.Diagnostics, "Reading the alert rule failed", err)
		return
	}
	m.Name, m.Kind = types.StringValue(fmt.Sprint(g["name"])), types.StringValue(fmt.Sprint(g["kind"]))
	if f, ok := g["threshold"].(float64); ok {
		m.Threshold = types.Float64Value(f)
	}
	if v := intOrNull(g["consecutive"]); !v.IsNull() {
		m.Consecutive = v
	}
	m.Check, m.Channel, m.ErrorContains, m.MessageTemplate, m.EscalateChannel = strOrNull(g["check"]), strOrNull(g["channel"]), strOrNull(g["error_contains"]), strOrNull(g["message_template"]), strOrNull(g["escalate_channel"])
	m.RenotifyMinutes, m.EscalateAfterMinutes = intOrNull(g["renotify_minutes"]), intOrNull(g["escalate_after_minutes"])
	m.Severity = types.StringValue(fmt.Sprint(g["severity"]))
	m.MinAgents, m.Tag, m.CheckType, m.Description = intOrNull(g["min_agents"]), strOrNull(g["tag"]), strOrNull(g["check_type"]), strOrNull(g["description"])
	m.ExtraChannels = nil
	if list, ok := g["extra_channels"].([]any); ok {
		for _, c := range list {
			m.ExtraChannels = append(m.ExtraChannels, types.StringValue(fmt.Sprint(c)))
		}
	}
	if b, ok := g["enabled"].(bool); ok {
		m.Enabled = types.BoolValue(b)
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *alertRuleResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m, st alertRuleModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.c.put(ctx, "/alerts/rules/"+st.ID.ValueString(), m.body()); err != nil {
		fail(&resp.Diagnostics, "Updating the alert rule failed", err)
		return
	}
	m.ID = st.ID
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *alertRuleResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m alertRuleModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/alerts/rules/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the alert rule failed", err)
	}
}
func (r *alertRuleResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}

// ---------------------------------------------------------------- vantageprobe_slo (the server has no edit call: any change replaces it)

type sloResource struct{ c *Client }

func NewSLOResource() resource.Resource { return &sloResource{} }

type sloModel struct {
	ID         types.String  `tfsdk:"id"`
	Name       types.String  `tfsdk:"name"`
	Objective  types.Float64 `tfsdk:"objective"`
	WindowDays types.Int64   `tfsdk:"window_days"`
	Check      types.String  `tfsdk:"check"`
	Group      types.String  `tfsdk:"group"`
	Tag        types.String  `tfsdk:"tag"`
	Channel    types.String  `tfsdk:"channel"`
}

func (r *sloResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_slo"
}
func (r *sloResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	fl := []planmodifier.Float64{float64planmodifier.RequiresReplace()}
	in := []planmodifier.Int64{int64planmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		Description: "A service level objective with an error budget and burn-rate alerts. Scope it to one check, a group or a tag (or none, for everything). The server has no edit call, so any change replaces it.",
		Attributes: map[string]schema.Attribute{
			"id":          idAttr,
			"name":        schema.StringAttribute{Required: true, PlanModifiers: replStr},
			"objective":   schema.Float64Attribute{Required: true, PlanModifiers: fl, Description: "Percent of runs that should pass, for example 99.9."},
			"window_days": schema.Int64Attribute{Required: true, PlanModifiers: in, Description: "1 to 90."},
			"check":       schema.StringAttribute{Optional: true, PlanModifiers: replStr},
			"group":       schema.StringAttribute{Optional: true, PlanModifiers: replStr},
			"tag":         schema.StringAttribute{Optional: true, PlanModifiers: replStr},
			"channel":     schema.StringAttribute{Optional: true, PlanModifiers: replStr, Description: "Alert channel name."},
		},
	}
}
func (r *sloResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *sloResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m sloModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.create(ctx, "/slos", map[string]any{"name": m.Name.ValueString(), "objective": m.Objective.ValueFloat64(), "window_days": m.WindowDays.ValueInt64(), "check": optStr(m.Check), "group": optStr(m.Group), "tag": optStr(m.Tag), "channel": optStr(m.Channel)})
	if err != nil {
		fail(&resp.Diagnostics, "Creating the SLO failed", err)
		return
	}
	m.ID = types.StringValue(id)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *sloResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m sloModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var list struct {
		SLOs []map[string]any `json:"slos"`
	}
	if err := r.c.get(ctx, "/slos", &list); err != nil {
		fail(&resp.Diagnostics, "Reading SLOs failed", err)
		return
	}
	for _, s := range list.SLOs {
		if s["id"] == m.ID.ValueString() {
			m.Name = types.StringValue(fmt.Sprint(s["name"]))
			if f, ok := s["objective"].(float64); ok {
				m.Objective = types.Float64Value(f)
			}
			if v := intOrNull(s["window_days"]); !v.IsNull() {
				m.WindowDays = v
			}
			resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}
func (r *sloResource) Update(context.Context, resource.UpdateRequest, *resource.UpdateResponse) {}
func (r *sloResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m sloModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/slos/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the SLO failed", err)
	}
}
func (r *sloResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}

// ---------------------------------------------------------------- vantageprobe_status_page

type statusPageResource struct{ c *Client }

func NewStatusPageResource() resource.Resource { return &statusPageResource{} }

type statusComponent struct {
	Check types.String `tfsdk:"check"`
	Label types.String `tfsdk:"label"`
}
type statusPageModel struct {
	ID          types.String      `tfsdk:"id"`
	Slug        types.String      `tfsdk:"slug"`
	Title       types.String      `tfsdk:"title"`
	Description types.String      `tfsdk:"description"`
	Banner      types.String      `tfsdk:"banner"`
	Published   types.Bool        `tfsdk:"published"`
	Components  []statusComponent `tfsdk:"components"`
}

func (r *statusPageResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_status_page"
}
func (r *statusPageResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A public status page at /status/<slug>, built from checks shown under public labels.",
		Attributes: map[string]schema.Attribute{
			"id":          idAttr,
			"slug":        schema.StringAttribute{Required: true, Description: "2 to 49 lowercase letters, digits or dashes."},
			"title":       schema.StringAttribute{Required: true},
			"description": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("")},
			"banner":      schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString(""), Description: "An announcement shown above the components."},
			"published":   schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false), PlanModifiers: []planmodifier.Bool{boolplanmodifier.UseStateForUnknown()}},
			"components": schema.ListNestedAttribute{Optional: true, Description: "In the order shown.", NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
				"check": schema.StringAttribute{Required: true, Description: "Check slug."},
				"label": schema.StringAttribute{Optional: true, Computed: true, Description: "What the public sees; defaults to the check's name."},
			}}},
		},
	}
}
func (r *statusPageResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (m statusPageModel) body() map[string]any {
	comps := []map[string]any{}
	for _, c := range m.Components {
		comps = append(comps, map[string]any{"check": c.Check.ValueString(), "label": c.Label.ValueString()})
	}
	return map[string]any{"slug": m.Slug.ValueString(), "title": m.Title.ValueString(), "description": m.Description.ValueString(), "banner": m.Banner.ValueString(), "published": m.Published.ValueBool(), "components": comps}
}
func (r *statusPageResource) fill(ctx context.Context, m *statusPageModel) error {
	var g struct {
		Slug, Title, Description, Banner string
		Published                        bool
		Components                       []struct{ Check, Label string }
	}
	var raw map[string]any
	if err := r.c.get(ctx, "/status-pages/"+m.ID.ValueString(), &raw); err != nil {
		return err
	}
	g.Slug, g.Title, g.Description, g.Banner = fmt.Sprint(raw["slug"]), fmt.Sprint(raw["title"]), fmt.Sprint(raw["description"]), fmt.Sprint(raw["banner"])
	g.Published, _ = raw["published"].(bool)
	m.Slug, m.Title, m.Description, m.Banner, m.Published = types.StringValue(g.Slug), types.StringValue(g.Title), types.StringValue(g.Description), types.StringValue(g.Banner), types.BoolValue(g.Published)
	if cs, ok := raw["components"].([]any); ok {
		if len(cs) == 0 {
			m.Components = nil
		} else {
			m.Components = make([]statusComponent, 0, len(cs))
			for _, x := range cs {
				c, _ := x.(map[string]any)
				m.Components = append(m.Components, statusComponent{Check: types.StringValue(fmt.Sprint(c["check"])), Label: types.StringValue(fmt.Sprint(c["label"]))})
			}
		}
	}
	return nil
}
func (r *statusPageResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m statusPageModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.create(ctx, "/status-pages", m.body())
	if err != nil {
		fail(&resp.Diagnostics, "Creating the status page failed", err)
		return
	}
	m.ID = types.StringValue(id)
	if err := r.fill(ctx, &m); err != nil {
		fail(&resp.Diagnostics, "Reading the status page back failed", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *statusPageResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m statusPageModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.fill(ctx, &m); err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		fail(&resp.Diagnostics, "Reading the status page failed", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *statusPageResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m, st statusPageModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.c.put(ctx, "/status-pages/"+st.ID.ValueString(), m.body()); err != nil {
		fail(&resp.Diagnostics, "Updating the status page failed", err)
		return
	}
	m.ID = st.ID
	if err := r.fill(ctx, &m); err != nil {
		fail(&resp.Diagnostics, "Reading the status page back failed", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *statusPageResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m statusPageModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/status-pages/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the status page failed", err)
	}
}
func (r *statusPageResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}

// ---------------------------------------------------------------- vantageprobe_maintenance_window (replace-only)

type maintenanceResource struct{ c *Client }

func NewMaintenanceResource() resource.Resource { return &maintenanceResource{} }

type maintenanceModel struct {
	ID      types.String `tfsdk:"id"`
	Name    types.String `tfsdk:"name"`
	Minutes types.Int64  `tfsdk:"minutes"`
	Start   types.String `tfsdk:"start"`
	Check   types.String `tfsdk:"check"`
	Agent   types.String `tfsdk:"agent"`
	Weekly  types.Bool   `tfsdk:"weekly"`
}

func (r *maintenanceResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_maintenance_window"
}
func (r *maintenanceResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A planned window during which alerts are held back and runs are excluded from availability. The server has no edit call, so any change replaces it.",
		Attributes: map[string]schema.Attribute{
			"id":      idAttr,
			"name":    schema.StringAttribute{Required: true, PlanModifiers: replStr},
			"minutes": schema.Int64Attribute{Required: true, PlanModifiers: []planmodifier.Int64{int64planmodifier.RequiresReplace()}, Description: "5 to 20160."},
			"start":   schema.StringAttribute{Optional: true, Computed: true, PlanModifiers: replStr, Description: "RFC 3339 start time; now when omitted."},
			"check":   schema.StringAttribute{Optional: true, PlanModifiers: replStr, Description: "Check slug; every check when omitted."},
			"agent":   schema.StringAttribute{Optional: true, PlanModifiers: replStr, Description: "Agent name; every agent when omitted."},
			"weekly":  schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false), PlanModifiers: []planmodifier.Bool{boolplanmodifier.RequiresReplace()}, Description: "Repeat every 7 days at the same time."},
		},
	}
}
func (r *maintenanceResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *maintenanceResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m maintenanceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.create(ctx, "/maintenance", map[string]any{"name": m.Name.ValueString(), "minutes": m.Minutes.ValueInt64(), "start": optStr(m.Start), "check": optStr(m.Check), "agent": optStr(m.Agent), "weekly": m.Weekly.ValueBool()})
	if err != nil {
		fail(&resp.Diagnostics, "Creating the maintenance window failed", err)
		return
	}
	m.ID = types.StringValue(id)
	if m.Start.IsNull() || m.Start.IsUnknown() {
		var g map[string]any
		if err := r.c.get(ctx, "/maintenance/"+id, &g); err == nil {
			if s, ok := g["starts_at"].(string); ok {
				if t, perr := time.Parse(time.RFC3339Nano, s); perr == nil {
					s = t.UTC().Format(time.RFC3339)
				}
				m.Start = types.StringValue(s)
			}
		}
		if m.Start.IsUnknown() {
			m.Start = types.StringValue(time.Now().UTC().Format(time.RFC3339))
		}
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *maintenanceResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m maintenanceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var g map[string]any
	if err := r.c.get(ctx, "/maintenance/"+m.ID.ValueString(), &g); err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		fail(&resp.Diagnostics, "Reading the maintenance window failed", err)
		return
	}
	m.Name = types.StringValue(fmt.Sprint(g["name"]))
	if b, ok := g["weekly"].(bool); ok {
		m.Weekly = types.BoolValue(b)
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...) // start, minutes, check and agent stay as configured: the server returns them in other shapes
}
func (r *maintenanceResource) Update(context.Context, resource.UpdateRequest, *resource.UpdateResponse) {
}
func (r *maintenanceResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m maintenanceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/maintenance/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the maintenance window failed", err)
	}
}
func (r *maintenanceResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}

// ---------------------------------------------------------------- vantageprobe_change (replace-only)

type changeResource struct{ c *Client }

func NewChangeResource() resource.Resource { return &changeResource{} }

type changeModel struct {
	ID     types.String `tfsdk:"id"`
	Title  types.String `tfsdk:"title"`
	Kind   types.String `tfsdk:"kind"`
	Tag    types.String `tfsdk:"tag"`
	Group  types.String `tfsdk:"group"`
	Check  types.String `tfsdk:"check"`
	URL    types.String `tfsdk:"url"`
	Detail types.String `tfsdk:"detail"`
	TS     types.String `tfsdk:"ts"`
}

func (r *changeResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_change"
}
func (r *changeResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A recorded change (a deploy, a configuration change, an incident): marked on charts, mentioned in alerts and measured for impact. Pair it with a trigger so it is recorded each time you roll something out.",
		Attributes: map[string]schema.Attribute{
			"id":     idAttr,
			"title":  schema.StringAttribute{Required: true, PlanModifiers: replStr},
			"kind":   schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("deploy"), PlanModifiers: replStr, Description: "deploy, config, incident or other."},
			"tag":    schema.StringAttribute{Optional: true, PlanModifiers: replStr, Description: "Limit what it affects to checks with this tag (or use group or check; none = every check)."},
			"group":  schema.StringAttribute{Optional: true, PlanModifiers: replStr},
			"check":  schema.StringAttribute{Optional: true, PlanModifiers: replStr, Description: "Check slug."},
			"url":    schema.StringAttribute{Optional: true, PlanModifiers: replStr},
			"detail": schema.StringAttribute{Optional: true, PlanModifiers: replStr},
			"ts":     schema.StringAttribute{Optional: true, Computed: true, PlanModifiers: replStr, Description: "RFC 3339 time of the change; now when omitted."},
		},
	}
}
func (r *changeResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *changeResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m changeModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.create(ctx, "/changes", map[string]any{"title": m.Title.ValueString(), "kind": m.Kind.ValueString(), "tag": optStr(m.Tag), "group": optStr(m.Group), "check": optStr(m.Check), "url": optStr(m.URL), "detail": optStr(m.Detail), "ts": optStr(m.TS)})
	if err != nil {
		fail(&resp.Diagnostics, "Recording the change failed", err)
		return
	}
	m.ID = types.StringValue(id)
	if m.TS.IsNull() || m.TS.IsUnknown() {
		var g map[string]any
		_ = r.c.get(ctx, "/changes/"+id, &g)
		if s, ok := g["ts"].(string); ok {
			m.TS = types.StringValue(s)
		} else {
			m.TS = types.StringValue(time.Now().UTC().Format(time.RFC3339))
		}
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *changeResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m changeModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var g map[string]any
	if err := r.c.get(ctx, "/changes/"+m.ID.ValueString(), &g); err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		fail(&resp.Diagnostics, "Reading the change failed", err)
		return
	}
	m.Title, m.Kind = types.StringValue(strings.TrimSpace(fmt.Sprint(g["title"]))), types.StringValue(fmt.Sprint(g["kind"]))
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *changeResource) Update(context.Context, resource.UpdateRequest, *resource.UpdateResponse) {}
func (r *changeResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m changeModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/changes/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the change failed", err)
	}
}
func (r *changeResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}

// ---------------------------------------------------------------- vantageprobe_secret (write-only)

type secretResource struct{ c *Client }

func NewSecretResource() resource.Resource { return &secretResource{} }

type secretModel struct {
	ID    types.String `tfsdk:"id"`
	Name  types.String `tfsdk:"name"`
	Value types.String `tfsdk:"value"`
}

func (r *secretResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_secret"
}
func (r *secretResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A team secret, referenced as {{secret.NAME}} by checks and alert channels. The value is stored encrypted by VantageProbe and cannot be read back, so Terraform keeps it in its state: protect the state. Changes made in the interface are not detected.",
		Attributes: map[string]schema.Attribute{
			"id":    idAttr,
			"name":  schema.StringAttribute{Required: true, PlanModifiers: replStr, Description: "Upper-case letters, digits and underscores."},
			"value": schema.StringAttribute{Required: true, Sensitive: true},
		},
	}
}
func (r *secretResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *secretResource) save(ctx context.Context, m *secretModel, d *diag.Diagnostics) {
	if err := r.c.put(ctx, "/secrets/"+m.Name.ValueString(), map[string]any{"value": m.Value.ValueString()}); err != nil {
		fail(d, "Saving the secret failed", err)
		return
	}
	m.ID = m.Name
}
func (r *secretResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m secretModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	r.save(ctx, &m, &resp.Diagnostics)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
	}
}
func (r *secretResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m secretModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var list struct {
		Secrets []struct {
			Name string `json:"name"`
		} `json:"secrets"`
	}
	if err := r.c.get(ctx, "/secrets", &list); err != nil {
		fail(&resp.Diagnostics, "Reading secrets failed", err)
		return
	}
	for _, s := range list.Secrets {
		if s.Name == m.Name.ValueString() {
			return
		}
	}
	resp.State.RemoveResource(ctx)
}
func (r *secretResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m secretModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	r.save(ctx, &m, &resp.Diagnostics)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
	}
}
func (r *secretResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m secretModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/secrets/"+m.Name.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the secret failed", err)
	}
}
