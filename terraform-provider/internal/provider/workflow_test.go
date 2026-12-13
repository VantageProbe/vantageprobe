package provider

import (
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/types"
)

func TestWorkflowBodyCarriesTheGraphAsJSONNotAsText(t *testing.T) {
	m := workflowModel{
		Name: types.StringValue("Open a ticket"), Enabled: types.BoolValue(true), OnState: types.StringValue("both"),
		Graph: types.StringValue(`{"nodes":[{"id":"trigger","type":"trigger","name":"Alert","config":{}}],"edges":[]}`),
	}
	b, err := m.body()
	if err != nil {
		t.Fatal(err)
	}
	g, ok := b["graph"].(map[string]any)
	if !ok {
		t.Fatalf("graph should be an object, got %T", b["graph"])
	}
	if len(g["nodes"].([]any)) != 1 || b["on_state"] != "both" {
		t.Fatalf("unexpected body: %v", b)
	}
}

func TestWorkflowBodyRefusesAGraphThatIsNotJSON(t *testing.T) {
	m := workflowModel{Name: types.StringValue("x"), Graph: types.StringValue("{nodes:")}
	if _, err := m.body(); err == nil {
		t.Fatal("expected an error for invalid JSON")
	}
}
