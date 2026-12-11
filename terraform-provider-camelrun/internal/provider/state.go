package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

type typedSchema interface {
	Type() attr.Type
}

// values is a resource's attributes by name: the generic form every resource here reads its plan, config and state
// in, so the API conversion in convert.go applies to all of them.
type values map[string]attr.Value

// readValues decodes raw (a plan, config or state) with the schema's type. It returns nil for a null raw value.
func readValues(ctx context.Context, s typedSchema, raw tftypes.Value) (values, diag.Diagnostics) {
	var diags diag.Diagnostics
	if raw.IsNull() {
		return nil, diags
	}
	v, err := s.Type().ValueFromTerraform(ctx, raw)
	if err != nil {
		diags.AddError("Reading Terraform data", err.Error())
		return nil, diags
	}
	obj, ok := v.(basetypes.ObjectValue)
	if !ok {
		diags.AddError("Reading Terraform data", "the resource's data is not an object")
		return nil, diags
	}
	out := values{}
	for k, a := range obj.Attributes() {
		out[k] = a
	}
	return out, diags
}

// encode is vals as the schema's raw value. An attribute vals leaves out is null.
func encode(ctx context.Context, s typedSchema, vals values) (tftypes.Value, diag.Diagnostics) {
	var diags diag.Diagnostics
	attrTypes := attrTypesOf(s)
	attrs := map[string]attr.Value{}
	for name, t := range attrTypes {
		if v, ok := vals[name]; ok && v != nil {
			attrs[name] = v
		} else {
			attrs[name] = nullOf(t)
		}
	}
	obj, d := types.ObjectValue(attrTypes, attrs)
	diags.Append(d...)
	if diags.HasError() {
		return tftypes.Value{}, diags
	}
	raw, err := obj.ToTerraformValue(ctx)
	if err != nil {
		diags.AddError("Writing Terraform data", err.Error())
	}
	return raw, diags
}

func storeState(ctx context.Context, s typedSchema, vals values, into *tftypes.Value, diags *diag.Diagnostics) {
	raw, d := encode(ctx, s, vals)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func attrTypesOf(s typedSchema) map[string]attr.Type {
	return s.Type().(basetypes.ObjectType).AttrTypes
}

// attrType is the type of the schema's top-level attribute name.
func attrType(s typedSchema, name string) attr.Type {
	return attrTypesOf(s)[name]
}

// writeOnlyNames lists the schema's top-level write-only attributes: they are never kept in state.
func writeOnlyNames(s schema.Schema) []string {
	var out []string
	for name, a := range s.Attributes {
		if a.IsWriteOnly() {
			out = append(out, name)
		}
	}
	return out
}

// clearWriteOnly sets the schema's write-only attributes to null in vals.
func clearWriteOnly(s schema.Schema, vals values) {
	for _, name := range writeOnlyNames(s) {
		vals[name] = nullOf(attrType(s, name))
	}
}
