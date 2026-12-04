package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"sort"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

// The provider moves values between Terraform and the API generically: an attribute `allowed_hosts` is the API field
// `allowedHosts`, a nested attribute is a JSON object, a list or set is an array, and a jsontypes.Normalized string is
// raw JSON. Each resource handles the few fields that don't follow that shape itself.

// camel turns a snake_case attribute name into the API's camelCase field name.
func camel(s string) string {
	parts := strings.Split(s, "_")
	for i := 1; i < len(parts); i++ {
		if parts[i] != "" {
			parts[i] = strings.ToUpper(parts[i][:1]) + parts[i][1:]
		}
	}
	return strings.Join(parts, "")
}

// toAPI is v as JSON. ok is false for a null or unknown value (the field is left out).
func toAPI(v attr.Value) (out any, ok bool) {
	if v == nil || v.IsNull() || v.IsUnknown() {
		return nil, false
	}
	switch tv := v.(type) {
	case jsontypes.Normalized:
		return json.RawMessage(tv.ValueString()), true
	case basetypes.StringValue:
		return tv.ValueString(), true
	case basetypes.BoolValue:
		return tv.ValueBool(), true
	case basetypes.Int64Value:
		return tv.ValueInt64(), true
	case basetypes.Float64Value:
		return tv.ValueFloat64(), true
	case basetypes.NumberValue:
		f, _ := tv.ValueBigFloat().Float64()
		return f, true
	case basetypes.ListValue:
		return elementsToAPI(tv.Elements()), true
	case basetypes.SetValue:
		return elementsToAPI(tv.Elements()), true
	case basetypes.MapValue:
		m := map[string]any{}
		for k, e := range tv.Elements() {
			if x, ok := toAPI(e); ok {
				m[k] = x
			}
		}
		return m, true
	case basetypes.ObjectValue:
		return attrsToAPI(tv.Attributes()), true
	}
	// A custom type wrapping a string (none other is used).
	if sv, ok := v.(basetypes.StringValuable); ok {
		s, _ := sv.ToStringValue(context.Background())
		return s.ValueString(), true
	}
	return nil, false
}

func elementsToAPI(elems []attr.Value) []any {
	out := make([]any, 0, len(elems))
	for _, e := range elems {
		if x, ok := toAPI(e); ok {
			out = append(out, x)
		}
	}
	return out
}

// attrsToAPI is an object's known, non-null attributes under their API names.
func attrsToAPI(attrs map[string]attr.Value) map[string]any {
	m := map[string]any{}
	for name, e := range attrs {
		if x, ok := toAPI(e); ok {
			m[camel(name)] = x
		}
	}
	return m
}

// fromAPI is the API value x as a value of type t. prior is what the plan or state held (nil when there is none, as
// after an import): it settles the cases where the API's form differs from the configuration's without a change.
//   - The API leaves out a false, an empty string or an empty list that the configuration sets: the prior is kept.
//   - The API returns an empty list or map where the configuration has none: null is kept.
//   - The API masks a credential in a string (`***`): the prior is kept when it masks to the same text.
//   - JSON that is semantically equal to the prior keeps the prior's formatting.
func fromAPI(x any, t attr.Type, prior attr.Value) attr.Value {
	if prior != nil && prior.IsUnknown() {
		prior = nil
	}
	if x == nil {
		if prior != nil && !prior.IsNull() && isZero(prior) {
			return prior
		}
		return nullOf(t)
	}
	if prior != nil && prior.IsNull() && isEmptyCollection(x) {
		return nullOf(t)
	}
	switch tt := t.(type) {
	case jsontypes.NormalizedType:
		b, err := json.Marshal(x)
		if err != nil {
			return nullOf(t)
		}
		got := jsontypes.NewNormalizedValue(string(b))
		if p, ok := prior.(jsontypes.Normalized); ok && !p.IsNull() && jsonEqual(p.ValueString(), string(b)) {
			return p
		}
		return got
	case basetypes.StringType:
		s, ok := x.(string)
		if !ok {
			b, _ := json.Marshal(x)
			s = string(b)
		}
		if p, ok := prior.(basetypes.StringValue); ok && !p.IsNull() && strings.Contains(s, "***") && maskMatches(s, p.ValueString()) {
			return p
		}
		return types.StringValue(s)
	case basetypes.BoolType:
		b, ok := x.(bool)
		if !ok {
			return nullOf(t)
		}
		return types.BoolValue(b)
	case basetypes.Int64Type:
		f, ok := number(x)
		if !ok {
			return nullOf(t)
		}
		return types.Int64Value(int64(math.Round(f)))
	case basetypes.Float64Type:
		f, ok := number(x)
		if !ok {
			return nullOf(t)
		}
		return types.Float64Value(f)
	case basetypes.NumberType:
		f, ok := number(x)
		if !ok {
			return nullOf(t)
		}
		return types.NumberValue(big.NewFloat(f))
	case basetypes.ListType:
		arr, ok := x.([]any)
		if !ok {
			return nullOf(t)
		}
		var priorElems []attr.Value
		if p, ok := prior.(basetypes.ListValue); ok && !p.IsNull() {
			priorElems = p.Elements()
		}
		elems := make([]attr.Value, 0, len(arr))
		for i, e := range arr {
			var pe attr.Value
			if i < len(priorElems) {
				pe = priorElems[i]
			}
			elems = append(elems, fromAPI(e, tt.ElemType, pe))
		}
		return types.ListValueMust(tt.ElemType, elems)
	case basetypes.SetType:
		arr, ok := x.([]any)
		if !ok {
			return nullOf(t)
		}
		elems := make([]attr.Value, 0, len(arr))
		for _, e := range arr {
			elems = append(elems, fromAPI(e, tt.ElemType, nil))
		}
		return types.SetValueMust(tt.ElemType, elems)
	case basetypes.MapType:
		obj, ok := x.(map[string]any)
		if !ok {
			return nullOf(t)
		}
		var priorElems map[string]attr.Value
		if p, ok := prior.(basetypes.MapValue); ok && !p.IsNull() {
			priorElems = p.Elements()
		}
		elems := map[string]attr.Value{}
		for k, e := range obj {
			elems[k] = fromAPI(e, tt.ElemType, priorElems[k])
		}
		return types.MapValueMust(tt.ElemType, elems)
	case basetypes.ObjectType:
		obj, ok := x.(map[string]any)
		if !ok {
			return nullOf(t)
		}
		var priorAttrs map[string]attr.Value
		if p, ok := prior.(basetypes.ObjectValue); ok && !p.IsNull() {
			priorAttrs = p.Attributes()
		}
		return types.ObjectValueMust(tt.AttrTypes, objectAttrsFromAPI(obj, tt.AttrTypes, priorAttrs))
	}
	return nullOf(t)
}

// objectAttrsFromAPI is fromAPI for each attribute of an object type, read from the API object by camelCase name.
func objectAttrsFromAPI(obj map[string]any, attrTypes map[string]attr.Type, prior map[string]attr.Value) map[string]attr.Value {
	vals := map[string]attr.Value{}
	for name, at := range attrTypes {
		var p attr.Value
		if prior != nil {
			p = prior[name]
		}
		vals[name] = fromAPI(obj[camel(name)], at, p)
	}
	return vals
}

func number(x any) (float64, bool) {
	switch n := x.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	}
	return 0, false
}

func isZero(v attr.Value) bool {
	switch tv := v.(type) {
	case basetypes.BoolValue:
		return !tv.ValueBool()
	case basetypes.StringValue:
		return tv.ValueString() == ""
	case basetypes.Int64Value:
		return tv.ValueInt64() == 0
	case basetypes.Float64Value:
		return tv.ValueFloat64() == 0
	case basetypes.ListValue:
		return len(tv.Elements()) == 0
	case basetypes.SetValue:
		return len(tv.Elements()) == 0
	case basetypes.MapValue:
		return len(tv.Elements()) == 0
	}
	return false
}

func isEmptyCollection(x any) bool {
	switch c := x.(type) {
	case []any:
		return len(c) == 0
	case map[string]any:
		return len(c) == 0
	}
	return false
}

// nullOf is the null value of t.
func nullOf(t attr.Type) attr.Value {
	switch tt := t.(type) {
	case jsontypes.NormalizedType:
		return jsontypes.NewNormalizedNull()
	case basetypes.StringType:
		return types.StringNull()
	case basetypes.BoolType:
		return types.BoolNull()
	case basetypes.Int64Type:
		return types.Int64Null()
	case basetypes.Float64Type:
		return types.Float64Null()
	case basetypes.NumberType:
		return types.NumberNull()
	case basetypes.ListType:
		return types.ListNull(tt.ElemType)
	case basetypes.SetType:
		return types.SetNull(tt.ElemType)
	case basetypes.MapType:
		return types.MapNull(tt.ElemType)
	case basetypes.ObjectType:
		return types.ObjectNull(tt.AttrTypes)
	}
	v, err := t.ValueFromTerraform(context.Background(), tftypes.NewValue(t.TerraformType(context.Background()), nil))
	if err != nil {
		panic(fmt.Sprintf("no null value for %T: %v", t, err))
	}
	return v
}

// unknownOf is the unknown value of t.
func unknownOf(t attr.Type) attr.Value {
	v, err := t.ValueFromTerraform(context.Background(), tftypes.NewValue(t.TerraformType(context.Background()), tftypes.UnknownValue))
	if err != nil {
		panic(fmt.Sprintf("no unknown value for %T: %v", t, err))
	}
	return v
}

func jsonEqual(a, b string) bool {
	var x, y any
	if json.Unmarshal([]byte(a), &x) != nil || json.Unmarshal([]byte(b), &y) != nil {
		return false
	}
	xa, _ := json.Marshal(x)
	ya, _ := json.Marshal(y)
	return string(xa) == string(ya)
}

// maskMatches reports whether masked (an API answer with `***` in place of credentials) is what the API makes of
// original: the text around each `***` must match, and each `***` stands for any run of characters.
func maskMatches(masked, original string) bool {
	if masked == original {
		return true
	}
	parts := strings.Split(masked, "***")
	for i := range parts {
		parts[i] = regexp.QuoteMeta(parts[i])
	}
	re, err := regexp.Compile("^" + strings.Join(parts, ".*?") + "$")
	if err != nil {
		return false
	}
	return re.MatchString(original)
}

// sortedKeys is m's keys in order.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// stringsOf is a list or set of strings as a Go slice (nil when null or unknown).
func stringsOf(v attr.Value) []string {
	var elems []attr.Value
	switch tv := v.(type) {
	case basetypes.ListValue:
		if tv.IsNull() || tv.IsUnknown() {
			return nil
		}
		elems = tv.Elements()
	case basetypes.SetValue:
		if tv.IsNull() || tv.IsUnknown() {
			return nil
		}
		elems = tv.Elements()
	default:
		return nil
	}
	out := make([]string, 0, len(elems))
	for _, e := range elems {
		if s, ok := e.(basetypes.StringValue); ok && !s.IsNull() && !s.IsUnknown() {
			out = append(out, s.ValueString())
		}
	}
	return out
}

// stringMapOf is a map of strings as a Go map (nil when null or unknown).
func stringMapOf(v attr.Value) map[string]string {
	mv, ok := v.(basetypes.MapValue)
	if !ok || mv.IsNull() || mv.IsUnknown() {
		return nil
	}
	out := map[string]string{}
	for k, e := range mv.Elements() {
		if s, ok := e.(basetypes.StringValue); ok && !s.IsNull() && !s.IsUnknown() {
			out[k] = s.ValueString()
		}
	}
	return out
}

func strOf(v attr.Value) string {
	if s, ok := v.(basetypes.StringValue); ok && !s.IsNull() && !s.IsUnknown() {
		return s.ValueString()
	}
	return ""
}

func boolOf(v attr.Value) bool {
	if b, ok := v.(basetypes.BoolValue); ok && !b.IsNull() && !b.IsUnknown() {
		return b.ValueBool()
	}
	return false
}

func known(v attr.Value) bool { return v != nil && !v.IsNull() && !v.IsUnknown() }

// addDiags appends d to into and reports whether d had errors.
func addDiags(into *diag.Diagnostics, d diag.Diagnostics) bool {
	into.Append(d...)
	return d.HasError()
}
