package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type checkResource struct{ c *Client }

func NewCheckResource() resource.Resource { return &checkResource{} }

type checkModel struct {
	ID              types.String `tfsdk:"id"`
	Name            types.String `tfsdk:"name"`
	Slug            types.String `tfsdk:"slug"`
	Type            types.String `tfsdk:"type"`
	Target          types.String `tfsdk:"target"`
	IntervalSeconds types.Int64  `tfsdk:"interval_seconds"`
	TimeoutSeconds  types.Int64  `tfsdk:"timeout_seconds"`
	Enabled         types.Bool   `tfsdk:"enabled"`
	Group           types.String `tfsdk:"group"`
	Tags            types.Set    `tfsdk:"tags"`
	Environment     types.String `tfsdk:"environment"`
	AllAgents       types.Bool   `tfsdk:"all_agents"`
	ConfigJSON      types.String `tfsdk:"config_json"`
}

func (r *checkResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_check"
}

func (r *checkResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A synthetic check. type is one of http, api, tcp, dns, ping, browser, traceroute, ssl, bgp, smtp, ftp, sip, snmp, perf, a2a, ssh, ntp, udp, websocket, grpc, heartbeat, domain, postgres, mysql, redis, mongodb.",
		Attributes: map[string]schema.Attribute{
			"id":               schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name":             schema.StringAttribute{Required: true},
			"slug":             schema.StringAttribute{Optional: true, Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}, Description: "Stable short name used in URLs and the API. Generated from the name when omitted."},
			"type":             schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"target":           schema.StringAttribute{Required: true, Description: "URL, host or host:port, depending on the type."},
			"interval_seconds": schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(300)},
			"timeout_seconds":  schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(60)},
			"enabled":          schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true)},
			"group":            schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("")},
			"tags":             schema.SetAttribute{Optional: true, ElementType: types.StringType},
			"environment":      schema.StringAttribute{Optional: true, Description: "Name of an environment (see vantageprobe_environment) whose variable values this check uses."},
			"all_agents":       schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true), Description: "Run from every agent. Set false and use config_json sites/agents to pick."},
			"config_json":      schema.StringAttribute{Optional: true, Description: "Type-specific settings as JSON (use jsonencode), for example {\"expected_status\":200,\"assertions\":[\"body contains ok\"]}. Same keys as the API's config object. Not read back from the server, so changes made in the UI to these settings are not reported as drift."},
		},
	}
}

func (r *checkResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	if c, ok := req.ProviderData.(*Client); ok {
		r.c = c
	}
}

func (m checkModel) toAPI(ctx context.Context) (Check, error) {
	c := Check{Name: m.Name.ValueString(), Slug: m.Slug.ValueString(), Type: m.Type.ValueString(), Target: m.Target.ValueString(),
		IntervalSeconds: m.IntervalSeconds.ValueInt64(), TimeoutSeconds: m.TimeoutSeconds.ValueInt64(), Enabled: m.Enabled.ValueBool(), Group: m.Group.ValueString(), Tags: []string{}}
	if !m.Tags.IsNull() && !m.Tags.IsUnknown() {
		if d := m.Tags.ElementsAs(ctx, &c.Tags, false); d.HasError() {
			return c, errors.New("tags must be a set of strings")
		}
	}
	if !m.Environment.IsNull() && m.Environment.ValueString() != "" {
		e := m.Environment.ValueString()
		c.Environment = &e
	}
	if !m.AllAgents.IsNull() {
		a := m.AllAgents.ValueBool()
		c.AllAgents = &a
	}
	if !m.ConfigJSON.IsNull() && m.ConfigJSON.ValueString() != "" {
		if err := json.Unmarshal([]byte(m.ConfigJSON.ValueString()), &c.Config); err != nil {
			return c, fmt.Errorf("config_json is not a JSON object: %w", err)
		}
	}
	return c, nil
}

func (r *checkResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan checkModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	in, err := plan.toAPI(ctx)
	if err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("config_json"), "Invalid check", err.Error())
		return
	}
	id, err := r.c.CreateCheck(ctx, in)
	if err != nil {
		resp.Diagnostics.AddError("Creating the check failed", err.Error())
		return
	}
	plan.ID = types.StringValue(id)
	r.refresh(ctx, &plan, resp)
}

// refresh fills the computed fields (slug) from the server and saves the state.
func (r *checkResource) refresh(ctx context.Context, m *checkModel, resp *resource.CreateResponse) {
	got, err := r.c.GetCheck(ctx, m.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Reading the check back failed", err.Error())
		return
	}
	m.Slug = types.StringValue(got.Slug)
	resp.Diagnostics.Append(resp.State.Set(ctx, m)...)
}

func (r *checkResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var st checkModel
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if resp.Diagnostics.HasError() {
		return
	}
	got, err := r.c.GetCheck(ctx, st.ID.ValueString())
	var nf NotFound
	if errors.As(err, &nf) {
		resp.State.RemoveResource(ctx) // deleted outside Terraform: plan to create it again
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Reading the check failed", err.Error())
		return
	}
	st.Name, st.Slug, st.Type, st.Target = types.StringValue(got.Name), types.StringValue(got.Slug), types.StringValue(got.Type), types.StringValue(got.Target)
	st.IntervalSeconds, st.TimeoutSeconds, st.Enabled, st.Group = types.Int64Value(got.IntervalSeconds), types.Int64Value(got.TimeoutSeconds), types.BoolValue(got.Enabled), types.StringValue(got.Group)
	if len(got.Tags) > 0 || !st.Tags.IsNull() {
		st.Tags, _ = types.SetValueFrom(ctx, types.StringType, got.Tags)
		if len(got.Tags) == 0 {
			st.Tags = types.SetNull(types.StringType)
		}
	}
	if got.Environment != nil {
		st.Environment = types.StringValue(*got.Environment)
	} else if !st.Environment.IsNull() {
		st.Environment = types.StringNull()
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &st)...)
}

func (r *checkResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, st checkModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if resp.Diagnostics.HasError() {
		return
	}
	in, err := plan.toAPI(ctx)
	if err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("config_json"), "Invalid check", err.Error())
		return
	}
	if err := r.c.UpdateCheck(ctx, st.ID.ValueString(), in); err != nil {
		resp.Diagnostics.AddError("Updating the check failed", err.Error())
		return
	}
	plan.ID = st.ID
	got, err := r.c.GetCheck(ctx, st.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Reading the check back failed", err.Error())
		return
	}
	plan.Slug = types.StringValue(got.Slug)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *checkResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var st checkModel
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if err := r.c.DeleteCheck(ctx, st.ID.ValueString()); err != nil {
		var nf NotFound
		if !errors.As(err, &nf) {
			resp.Diagnostics.AddError("Deleting the check failed", err.Error())
		}
	}
}

func (r *checkResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
