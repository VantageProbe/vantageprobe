package provider

import (
	"context"
	"os"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type vantageprobeProvider struct{ version string }

func New(version string) func() provider.Provider {
	return func() provider.Provider { return &vantageprobeProvider{version: version} }
}

type providerModel struct {
	URL   types.String `tfsdk:"url"`
	Token types.String `tfsdk:"token"`
}

func (p *vantageprobeProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "vantageprobe"
	resp.Version = p.version
}

func (p *vantageprobeProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manage a VantageProbe team (checks, variables, environments, endpoint tests) as code. Everything is scoped to the team the API token belongs to.",
		Attributes: map[string]schema.Attribute{
			"url":   schema.StringAttribute{Optional: true, Description: "Address of the control plane, for example https://vantageprobe.example.com. Or set VANTAGEPROBE_URL."},
			"token": schema.StringAttribute{Optional: true, Sensitive: true, Description: "A team API token (Settings → API tokens) with the admin role. Or set VANTAGEPROBE_TOKEN."},
		},
	}
}

func (p *vantageprobeProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var m providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	url, token := os.Getenv("VANTAGEPROBE_URL"), os.Getenv("VANTAGEPROBE_TOKEN")
	if !m.URL.IsNull() && !m.URL.IsUnknown() {
		url = m.URL.ValueString()
	}
	if !m.Token.IsNull() && !m.Token.IsUnknown() {
		token = m.Token.ValueString()
	}
	if url == "" {
		resp.Diagnostics.AddError("Missing url", "Set the provider's url or the VANTAGEPROBE_URL environment variable.")
	}
	if token == "" {
		resp.Diagnostics.AddError("Missing token", "Set the provider's token or the VANTAGEPROBE_TOKEN environment variable.")
	}
	if resp.Diagnostics.HasError() {
		return
	}
	c := NewClient(url, token)
	resp.ResourceData, resp.DataSourceData = c, c
}

func (p *vantageprobeProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{NewCheckResource, NewVariableResource, NewEnvironmentResource, NewEndpointTestResource, NewAlertChannelResource, NewAlertRuleResource, NewSLOResource, NewStatusPageResource, NewMaintenanceResource, NewChangeResource, NewSecretResource, NewExternalSecretResource, NewWorkflowResource}
}

func (p *vantageprobeProvider) DataSources(context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{NewChecksDataSource}
}
