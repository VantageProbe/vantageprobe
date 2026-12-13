package provider

import (
	"context"
	"errors"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	dschema "github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/float64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/float64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

func clientFrom(data any) *Client { c, _ := data.(*Client); return c }

// ---------------- variable ----------------

type variableResource struct{ c *Client }

func NewVariableResource() resource.Resource { return &variableResource{} }

type variableModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	Value       types.String `tfsdk:"value"`
	Environment types.String `tfsdk:"environment"`
}

func (r *variableResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_variable"
}
func (r *variableResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A team variable, used as {{var.NAME}} in checks and tests. Without environment it is the default value; with one, it overrides the default for checks in that environment. Variables are not secret: use the secrets API for credentials.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name":        schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"value":       schema.StringAttribute{Required: true},
			"environment": schema.StringAttribute{Optional: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		},
	}
}
func (r *variableResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func varID(name, env string) string { return env + "/" + name }
func (r *variableResource) save(ctx context.Context, m variableModel, diags interface{ AddError(string, string) }) bool {
	if err := r.c.SetVariable(ctx, m.Name.ValueString(), m.Environment.ValueString(), m.Value.ValueString()); err != nil {
		diags.AddError("Saving the variable failed", err.Error())
		return false
	}
	return true
}
func (r *variableResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m variableModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() || !r.save(ctx, m, &resp.Diagnostics) {
		return
	}
	m.ID = types.StringValue(varID(m.Name.ValueString(), m.Environment.ValueString()))
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *variableResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m variableModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	v, err := r.c.GetVariable(ctx, m.Name.ValueString(), m.Environment.ValueString())
	var nf NotFound
	if errors.As(err, &nf) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Reading the variable failed", err.Error())
		return
	}
	m.Value = types.StringValue(v)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *variableResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m variableModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() || !r.save(ctx, m, &resp.Diagnostics) {
		return
	}
	m.ID = types.StringValue(varID(m.Name.ValueString(), m.Environment.ValueString()))
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *variableResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m variableModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.DeleteVariable(ctx, m.Name.ValueString(), m.Environment.ValueString()); err != nil {
		var nf NotFound
		if !errors.As(err, &nf) {
			resp.Diagnostics.AddError("Deleting the variable failed", err.Error())
		}
	}
}
func (r *variableResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	// "<environment>/<name>", or "/<name>" for the default value
	env, name, ok := strings.Cut(req.ID, "/")
	if !ok {
		resp.Diagnostics.AddError("Bad import id", "Use <environment>/<name>, or /<name> for the default value.")
		return
	}
	m := variableModel{ID: types.StringValue(req.ID), Name: types.StringValue(name), Value: types.StringValue(""), Environment: types.StringNull()}
	if env != "" {
		m.Environment = types.StringValue(env)
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

// ---------------- environment ----------------

type environmentResource struct{ c *Client }

func NewEnvironmentResource() resource.Resource { return &environmentResource{} }

type environmentModel struct {
	ID   types.String `tfsdk:"id"`
	Name types.String `tfsdk:"name"`
}

func (r *environmentResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_environment"
}
func (r *environmentResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A named set of variable overrides (staging, production, ...).",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name": schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		},
	}
}
func (r *environmentResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *environmentResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m environmentModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.c.CreateEnvironment(ctx, m.Name.ValueString()); err != nil {
		resp.Diagnostics.AddError("Creating the environment failed", err.Error())
		return
	}
	m.ID = m.Name
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *environmentResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m environmentModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	ok, err := r.c.EnvironmentExists(ctx, m.Name.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Reading the environment failed", err.Error())
		return
	}
	if !ok {
		resp.State.RemoveResource(ctx)
	}
}
func (r *environmentResource) Update(context.Context, resource.UpdateRequest, *resource.UpdateResponse) {
}
func (r *environmentResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m environmentModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.DeleteEnvironment(ctx, m.Name.ValueString()); err != nil {
		var nf NotFound
		if !errors.As(err, &nf) {
			resp.Diagnostics.AddError("Deleting the environment failed", err.Error())
		}
	}
}
func (r *environmentResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resp.Diagnostics.Append(resp.State.Set(ctx, &environmentModel{ID: types.StringValue(req.ID), Name: types.StringValue(req.ID)})...)
}

// ---------------- endpoint test ----------------

type endpointTestResource struct{ c *Client }

func NewEndpointTestResource() resource.Resource { return &endpointTestResource{} }

type endpointTestModel struct {
	ID              types.String  `tfsdk:"id"`
	Name            types.String  `tfsdk:"name"`
	Type            types.String  `tfsdk:"type"`
	Target          types.String  `tfsdk:"target"`
	IntervalSeconds types.Int64   `tfsdk:"interval_seconds"`
	AlertPct        types.Float64 `tfsdk:"alert_pct"`
}

func (r *endpointTestResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_endpoint_test"
}
func (r *endpointTestResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	rep := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		Description: "A test every enrolled endpoint (employee device) runs. The server has no edit call for these, so changing any argument replaces the test.",
		Attributes: map[string]schema.Attribute{
			"id":               schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name":             schema.StringAttribute{Required: true, PlanModifiers: rep},
			"type":             schema.StringAttribute{Required: true, PlanModifiers: rep, Description: "http, tcp, dns, ping or ssl."},
			"target":           schema.StringAttribute{Required: true, PlanModifiers: rep},
			"interval_seconds": schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(300), PlanModifiers: []planmodifier.Int64{int64planmodifier.RequiresReplace()}},
			"alert_pct":        schema.Float64Attribute{Optional: true, Computed: true, Default: float64default.StaticFloat64(30), PlanModifiers: []planmodifier.Float64{float64planmodifier.RequiresReplace()}, Description: "Alert when this percentage of devices fail."},
		},
	}
}
func (r *endpointTestResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *endpointTestResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m endpointTestModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, err := r.c.CreateEndpointTest(ctx, EndpointTest{Name: m.Name.ValueString(), Type: m.Type.ValueString(), Target: m.Target.ValueString(), IntervalSeconds: m.IntervalSeconds.ValueInt64(), AlertPct: m.AlertPct.ValueFloat64()})
	if err != nil {
		resp.Diagnostics.AddError("Creating the endpoint test failed", err.Error())
		return
	}
	m.ID = types.StringValue(id)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *endpointTestResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m endpointTestModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	got, err := r.c.GetEndpointTest(ctx, m.ID.ValueString())
	var nf NotFound
	if errors.As(err, &nf) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Reading the endpoint test failed", err.Error())
		return
	}
	m.Name, m.Type, m.Target = types.StringValue(got.Name), types.StringValue(got.Type), types.StringValue(got.Target)
	m.IntervalSeconds, m.AlertPct = types.Int64Value(got.IntervalSeconds), types.Float64Value(got.AlertPct)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
func (r *endpointTestResource) Update(context.Context, resource.UpdateRequest, *resource.UpdateResponse) {
}
func (r *endpointTestResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m endpointTestModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.DeleteEndpointTest(ctx, m.ID.ValueString()); err != nil {
		var nf NotFound
		if !errors.As(err, &nf) {
			resp.Diagnostics.AddError("Deleting the endpoint test failed", err.Error())
		}
	}
}
func (r *endpointTestResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

// ---------------- data source: checks ----------------

type checksDataSource struct{ c *Client }

func NewChecksDataSource() datasource.DataSource { return &checksDataSource{} }

type checksDataModel struct {
	Tag    types.String `tfsdk:"tag"`
	Checks []struct {
		ID     types.String `tfsdk:"id"`
		Name   types.String `tfsdk:"name"`
		Slug   types.String `tfsdk:"slug"`
		Type   types.String `tfsdk:"type"`
		Target types.String `tfsdk:"target"`
	} `tfsdk:"checks"`
}

func (d *checksDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_checks"
}
func (d *checksDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	s := func() dschema.StringAttribute { return dschema.StringAttribute{Computed: true} }
	resp.Schema = dschema.Schema{
		Description: "The team's checks, optionally only those with a tag. Useful for wiring alerts or dashboards to checks managed elsewhere.",
		Attributes: map[string]dschema.Attribute{
			"tag": dschema.StringAttribute{Optional: true},
			"checks": dschema.ListNestedAttribute{Computed: true, NestedObject: dschema.NestedAttributeObject{Attributes: map[string]dschema.Attribute{
				"id": s(), "name": s(), "slug": s(), "type": s(), "target": s(),
			}}},
		},
	}
}
func (d *checksDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, _ *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData)
}
func (d *checksDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var m checksDataModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &m)...)
	list, err := d.c.ListChecks(ctx, m.Tag.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Listing checks failed", err.Error())
		return
	}
	m.Checks = nil
	for _, c := range list {
		m.Checks = append(m.Checks, struct {
			ID     types.String `tfsdk:"id"`
			Name   types.String `tfsdk:"name"`
			Slug   types.String `tfsdk:"slug"`
			Type   types.String `tfsdk:"type"`
			Target types.String `tfsdk:"target"`
		}{types.StringValue(c.ID), types.StringValue(c.Name), types.StringValue(c.Slug), types.StringValue(c.Type), types.StringValue(c.Target)})
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
