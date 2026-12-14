package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ---------------------------------------------------------------- vantageprobe_workflow

type workflowResource struct{ c *Client }

func NewWorkflowResource() resource.Resource { return &workflowResource{} }

type workflowModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	Description types.String `tfsdk:"description"`
	Enabled     types.Bool   `tfsdk:"enabled"`
	OnState     types.String `tfsdk:"on_state"`
	RuleID      types.String `tfsdk:"rule_id"`
	CheckID     types.String `tfsdk:"check_id"`
	Tag         types.String `tfsdk:"tag"`
	CheckType   types.String `tfsdk:"check_type"`
	Graph       types.String `tfsdk:"graph"`
}

func (r *workflowResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_workflow"
}
func (r *workflowResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "What happens when an alert opens or recovers: a graph of steps (request, lookup, condition, wait, notify). Draw it on the canvas once and keep the JSON here, or write it with jsonencode().",
		Attributes: map[string]schema.Attribute{
			"id":          idAttr,
			"name":        schema.StringAttribute{Required: true, Description: "Unique name, up to 80 characters."},
			"description": schema.StringAttribute{Optional: true},
			"enabled":     schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true)},
			"on_state":    schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("firing"), Description: "firing, ok or both: when an alert opens, recovers, or either."},
			"rule_id":     schema.StringAttribute{Optional: true, Description: "Only for this alert rule. Any rule when left out."},
			"check_id":    schema.StringAttribute{Optional: true, Description: "Only for this check. Any check when left out."},
			"tag":         schema.StringAttribute{Optional: true, Description: "Only for checks with this tag."},
			"check_type":  schema.StringAttribute{Optional: true, Description: "Only for this kind of check."},
			"graph":       schema.StringAttribute{Required: true, Description: "The graph as JSON: {\"nodes\": [...], \"edges\": [...]} with one trigger node. Secrets are referenced as {{secret.NAME}} and never stored here."},
		},
	}
}
func (r *workflowResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}

func (m workflowModel) body() (map[string]any, error) {
	var graph any
	if err := json.Unmarshal([]byte(m.Graph.ValueString()), &graph); err != nil {
		return nil, fmt.Errorf("graph is not valid JSON: %w", err)
	}
	return map[string]any{
		"name": m.Name.ValueString(), "description": m.Description.ValueString(), "enabled": m.Enabled.ValueBool(),
		"on_state": m.OnState.ValueString(), "rule_id": m.RuleID.ValueString(), "check_id": m.CheckID.ValueString(),
		"tag": m.Tag.ValueString(), "check_type": m.CheckType.ValueString(), "graph": graph,
	}, nil
}

func (r *workflowResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m workflowModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body, err := m.body()
	if err != nil {
		fail(&resp.Diagnostics, "Creating the workflow failed", err)
		return
	}
	id, err := r.c.create(ctx, "/workflows", body)
	if err != nil {
		fail(&resp.Diagnostics, "Creating the workflow failed", err)
		return
	}
	m.ID = types.StringValue(id)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

func (r *workflowResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m workflowModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var got map[string]any
	if err := r.c.get(ctx, "/workflows/"+m.ID.ValueString(), &got); err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		fail(&resp.Diagnostics, "Reading the workflow failed", err)
		return
	}
	m.Name = types.StringValue(fmt.Sprint(got["name"]))
	m.Description = strOrNull(got["description"])
	if b, ok := got["enabled"].(bool); ok {
		m.Enabled = types.BoolValue(b)
	}
	m.OnState = types.StringValue(fmt.Sprint(got["on_state"]))
	m.RuleID, m.CheckID, m.Tag, m.CheckType = strOrNull(got["rule_id"]), strOrNull(got["check_id"]), strOrNull(got["tag"]), strOrNull(got["check_type"])
	// the same graph written in another order or layout is not a change
	var mine any
	if json.Unmarshal([]byte(m.Graph.ValueString()), &mine) != nil || !reflect.DeepEqual(mine, got["graph"]) {
		if b, err := json.Marshal(got["graph"]); err == nil {
			m.Graph = types.StringValue(string(b))
		}
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

func (r *workflowResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m, st workflowModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &st)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body, err := m.body()
	if err != nil {
		fail(&resp.Diagnostics, "Updating the workflow failed", err)
		return
	}
	if err := r.c.put(ctx, "/workflows/"+st.ID.ValueString(), body); err != nil {
		fail(&resp.Diagnostics, "Updating the workflow failed", err)
		return
	}
	m.ID = st.ID
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

func (r *workflowResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m workflowModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/workflows/"+m.ID.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the workflow failed", err)
	}
}

func (r *workflowResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}
