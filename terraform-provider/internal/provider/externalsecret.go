package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ---------------------------------------------------------------- vantageprobe_external_secret

type externalSecretResource struct{ c *Client }

func NewExternalSecretResource() resource.Resource { return &externalSecretResource{} }

type externalSecretModel struct {
	ID        types.String `tfsdk:"id"`
	Name      types.String `tfsdk:"name"`
	Provider  types.String `tfsdk:"provider_name"`
	Reference types.Map    `tfsdk:"reference"`
}

func (r *externalSecretResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_external_secret"
}
func (r *externalSecretResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A team secret kept in another system. VantageProbe stores only the provider and the reference; the agent fetches the value when a run needs it, so no secret value is in Terraform state. Referenced as {{secret.NAME}} like any secret.",
		Attributes: map[string]schema.Attribute{
			"id":            idAttr,
			"name":          schema.StringAttribute{Required: true, PlanModifiers: replStr, Description: "Upper-case letters, digits and underscores."},
			"provider_name": schema.StringAttribute{Required: true, Description: "file, env, vault, conjur, cyberark_ccp, aws, azure or gcp."},
			"reference":     schema.MapAttribute{Required: true, ElementType: types.StringType, Description: "Where the secret is, for that provider, e.g. {path = \"app/db\", field = \"password\"} for vault. See docs/secrets.md for the fields of each."},
		},
	}
}
func (r *externalSecretResource) Configure(_ context.Context, req resource.ConfigureRequest, _ *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData)
}
func (r *externalSecretResource) save(ctx context.Context, m *externalSecretModel, d *diag.Diagnostics) {
	ref := map[string]string{}
	d.Append(m.Reference.ElementsAs(ctx, &ref, false)...)
	if d.HasError() {
		return
	}
	if err := r.c.put(ctx, "/secrets/"+m.Name.ValueString(), map[string]any{"provider": m.Provider.ValueString(), "reference": ref}); err != nil {
		fail(d, "Saving the secret failed", err)
		return
	}
	m.ID = m.Name
}
func (r *externalSecretResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var m externalSecretModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	r.save(ctx, &m, &resp.Diagnostics)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
	}
}
func (r *externalSecretResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var m externalSecretModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	var list struct {
		Secrets []struct {
			Name     string `json:"name"`
			Provider string `json:"provider"`
		} `json:"secrets"`
	}
	if err := r.c.get(ctx, "/secrets", &list); err != nil {
		fail(&resp.Diagnostics, "Reading secrets failed", err)
		return
	}
	for _, s := range list.Secrets {
		if s.Name == m.Name.ValueString() && s.Provider != "" {
			return
		}
	}
	resp.State.RemoveResource(ctx)
}
func (r *externalSecretResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var m externalSecretModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	r.save(ctx, &m, &resp.Diagnostics)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
	}
}
func (r *externalSecretResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var m externalSecretModel
	resp.Diagnostics.Append(req.State.Get(ctx, &m)...)
	if err := r.c.remove(ctx, "/secrets/"+m.Name.ValueString()); err != nil {
		fail(&resp.Diagnostics, "Deleting the secret failed", err)
	}
}
