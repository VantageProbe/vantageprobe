package main

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

// The result the agent sends and the control plane accepts are described once, in controlplane/result.schema.json. This fails when a
// field is added to, renamed in or retyped in Result without the schema (and so the control plane's checks) following, and the other way.
func TestResultMatchesSchema(t *testing.T) {
	raw, err := os.ReadFile("../controlplane/result.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Required   []string                          `json:"required"`
		Properties map[string]map[string]interface{} `json:"properties"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	types := func(p map[string]interface{}) []string {
		switch v := p["type"].(type) {
		case string:
			return []string{v}
		case []interface{}:
			var out []string
			for _, x := range v {
				out = append(out, x.(string))
			}
			return out
		}
		return nil // an enum: strings
	}
	has := func(ts []string, want ...string) bool {
		for _, t := range ts {
			for _, w := range want {
				if t == w {
					return true
				}
			}
		}
		return false
	}
	rt := reflect.TypeOf(Result{})
	inGo := map[string]bool{}
	for i := 0; i < rt.NumField(); i++ {
		f := rt.Field(i)
		if !f.IsExported() {
			continue
		}
		tag := f.Tag.Get("json")
		name, opts, _ := strings.Cut(tag, ",")
		if name == "" || name == "-" {
			continue
		}
		inGo[name] = true
		p, ok := schema.Properties[name]
		if !ok {
			t.Errorf("Result.%s (%q) is not in result.schema.json", f.Name, name)
			continue
		}
		ts := types(p)
		ft := f.Type
		if ft.Kind() == reflect.Ptr {
			ft = ft.Elem()
		}
		switch {
		case ft == reflect.TypeOf(json.RawMessage{}):
			if !has(ts, "object", "array") {
				t.Errorf("%s: raw JSON, but the schema says %v", name, ts)
			}
		case ft.Kind() == reflect.String && ft.PkgPath() == "":
			if ts != nil && !has(ts, "string") {
				t.Errorf("%s: string, but the schema says %v", name, ts)
			}
		case ft.Kind() == reflect.Struct: // time.Time is written as a string
			if !has(ts, "string") {
				t.Errorf("%s: a time, but the schema says %v", name, ts)
			}
		case ft.Kind() == reflect.Bool:
			if !has(ts, "boolean") {
				t.Errorf("%s: bool, but the schema says %v", name, ts)
			}
		case ft.Kind() == reflect.Int || ft.Kind() == reflect.Int64:
			if !has(ts, "integer", "number") {
				t.Errorf("%s: integer, but the schema says %v", name, ts)
			}
		case ft.Kind() == reflect.Map:
			if !has(ts, "object") {
				t.Errorf("%s: map, but the schema says %v", name, ts)
			}
		default:
			t.Errorf("%s: Go kind %s has no mapping in this test; add one", name, ft.Kind())
		}
		for _, r := range schema.Required {
			if r == name && strings.Contains(opts, "omitempty") {
				t.Errorf("%s is required by the schema but omitted when empty by the agent", name)
			}
		}
	}
	for name := range schema.Properties {
		if !inGo[name] {
			t.Errorf("%q is in result.schema.json but the agent does not send it", name)
		}
	}
	for _, r := range schema.Required {
		if !inGo[r] {
			t.Errorf("required %q is not sent by the agent", r)
		}
	}
}
