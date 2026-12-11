// Package schedule implements 5-field cron expression parsing, IANA timezone
// validation, DST-safe next-due computation, and interval schedule helpers.
package schedule

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
)

const cronSearchMaxYears = 8

var maxDaysInMonth = [13]int{0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}

type cronField struct {
	values     map[int]bool
	sorted     []int
	isWildcard bool
}

// ParsedCron holds compiled 5-field cron schedules.
type ParsedCron struct {
	minutes cronField
	hours   cronField
	doms    cronField
	months  cronField
	dows    cronField
}

// ValidateTimeZone validates an optional IANA timezone name (empty returns UTC, nil tz name).
func ValidateTimeZone(tz string) (*time.Location, string, error) {
	trimmed := strings.TrimSpace(tz)
	if trimmed == "" {
		return time.UTC, "", nil
	}
	loc, err := time.LoadLocation(trimmed)
	if err != nil {
		return nil, "", apierr.New("invalid_request", "`timeZone` must be a valid IANA timezone")
	}
	return loc, trimmed, nil
}

func invalidCron(detail string) error {
	return apierr.New("invalid_request", "Invalid cron expression: "+detail)
}

func parseStrictUint(raw, fieldName string) (int, error) {
	if raw == "" {
		return 0, invalidCron(fmt.Sprintf("invalid %s value '%s'", fieldName, raw))
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, invalidCron(fmt.Sprintf("invalid %s value '%s'", fieldName, raw))
		}
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return 0, invalidCron(fmt.Sprintf("invalid %s value '%s'", fieldName, raw))
	}
	return v, nil
}

func parseCronField(rawField, fieldName string, minVal, maxVal int, mapSevenToZero bool) (cronField, error) {
	field := strings.TrimSpace(rawField)
	if field == "" {
		return cronField{}, invalidCron("empty " + fieldName + " field")
	}
	parseMax := maxVal
	if mapSevenToZero {
		parseMax = 7
	}
	vals := make(map[int]bool)
	isWildcard := false

	for _, rawPart := range strings.Split(field, ",") {
		if rawPart == "" {
			return cronField{}, invalidCron(fmt.Sprintf("empty item in %s field '%s'", fieldName, field))
		}
		slashParts := strings.Split(rawPart, "/")
		if len(slashParts) > 2 {
			return cronField{}, invalidCron(fmt.Sprintf("invalid step syntax '%s' in %s", rawPart, fieldName))
		}
		rangePart := slashParts[0]
		step := 1
		if len(slashParts) == 2 {
			var err error
			step, err = parseStrictUint(slashParts[1], fieldName+" step")
			if err != nil {
				return cronField{}, err
			}
			if step <= 0 {
				return cronField{}, invalidCron(fieldName + " step must be a positive integer")
			}
		}

		var start, end int
		if rangePart == "*" {
			isWildcard = true
			start = minVal
			end = maxVal
		} else if strings.Contains(rangePart, "-") {
			bounds := strings.Split(rangePart, "-")
			if len(bounds) != 2 {
				return cronField{}, invalidCron(fmt.Sprintf("invalid range '%s' in %s", rangePart, fieldName))
			}
			lo, err := parseStrictUint(bounds[0], fieldName)
			if err != nil {
				return cronField{}, err
			}
			hi, err := parseStrictUint(bounds[1], fieldName)
			if err != nil {
				return cronField{}, err
			}
			if lo < minVal || hi > parseMax || lo > hi {
				return cronField{}, invalidCron(fmt.Sprintf("range '%s' out of bounds (%d-%d) in %s", rangePart, minVal, parseMax, fieldName))
			}
			start = lo
			end = hi
		} else {
			v, err := parseStrictUint(rangePart, fieldName)
			if err != nil {
				return cronField{}, err
			}
			if v < minVal || v > parseMax {
				return cronField{}, invalidCron(fmt.Sprintf("value '%s' out of bounds (%d-%d) in %s", rangePart, minVal, parseMax, fieldName))
			}
			start = v
			if len(slashParts) == 2 {
				end = max(v, maxVal)
			} else {
				end = v
			}
		}

		for v := start; v <= end; v += step {
			if mapSevenToZero && v == 7 {
				vals[0] = true
			} else {
				vals[v] = true
			}
		}
	}

	if len(vals) == 0 {
		return cronField{}, invalidCron(fieldName + " field matched no values")
	}
	sorted := make([]int, 0, len(vals))
	for v := range vals {
		sorted = append(sorted, v)
	}
	sort.Ints(sorted)
	return cronField{values: vals, sorted: sorted, isWildcard: isWildcard}, nil
}

// ParseCron parses and validates a 5-field cron expression.
func ParseCron(expr string) (*ParsedCron, string, error) {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return nil, "", invalidCron("expression must be a non-empty 5-field cron string")
	}
	parts := strings.Fields(trimmed)
	if len(parts) != 5 {
		return nil, "", invalidCron("expected 5 whitespace-separated fields (minute hour day-of-month month day-of-week)")
	}
	mins, err := parseCronField(parts[0], "minute", 0, 59, false)
	if err != nil {
		return nil, "", err
	}
	hrs, err := parseCronField(parts[1], "hour", 0, 23, false)
	if err != nil {
		return nil, "", err
	}
	doms, err := parseCronField(parts[2], "day-of-month", 1, 31, false)
	if err != nil {
		return nil, "", err
	}
	mons, err := parseCronField(parts[3], "month", 1, 12, false)
	if err != nil {
		return nil, "", err
	}
	dows, err := parseCronField(parts[4], "day-of-week", 0, 6, true)
	if err != nil {
		return nil, "", err
	}

	if !doms.isWildcard && dows.isWildcard {
		anyValid := false
		for _, m := range mons.sorted {
			if doms.sorted[0] <= maxDaysInMonth[m] {
				anyValid = true
				break
			}
		}
		if !anyValid {
			return nil, "", invalidCron("matches no valid calendar date")
		}
	}

	return &ParsedCron{
		minutes: mins,
		hours:   hrs,
		doms:    doms,
		months:  mons,
		dows:    dows,
	}, strings.Join(parts, " "), nil
}

// ValidateCronExpression normalizes and validates a 5-field cron string.
func ValidateCronExpression(expr string) (string, error) {
	_, norm, err := ParseCron(expr)
	return norm, err
}

func (c *ParsedCron) matchDay(dom, month, dow int) bool {
	if !c.months.values[month] {
		return false
	}
	domRestricted := !c.doms.isWildcard
	dowRestricted := !c.dows.isWildcard
	if domRestricted && dowRestricted {
		return c.doms.values[dom] || c.dows.values[dow]
	}
	if domRestricted {
		return c.doms.values[dom]
	}
	if dowRestricted {
		return c.dows.values[dow]
	}
	return true
}

// NextCronDue returns the next fire timestamp (Unix ms) strictly after afterMs in timeZone.
func NextCronDue(expr string, afterMs int64, timeZone string) (int64, error) {
	parsed, _, err := ParseCron(expr)
	if err != nil {
		return 0, err
	}
	loc, _, err := ValidateTimeZone(timeZone)
	if err != nil {
		return 0, err
	}

	// Start on the next whole minute strictly after afterMs.
	startMin := (afterMs/60_000 + 1) * 60_000
	limit := time.UnixMilli(startMin).UTC().AddDate(cronSearchMaxYears, 0, 0)

	cur := time.UnixMilli(startMin).In(loc)
	// Fast-skip days that don't match month/dom/dow, then scan matching hours/minutes.
	for !cur.After(limit) {
		if !parsed.matchDay(cur.Day(), int(cur.Month()), int(cur.Weekday())) {
			// Advance to midnight next local day (DST-safe via Date arithmetic).
			cur = time.Date(cur.Year(), cur.Month(), cur.Day()+1, 0, 0, 0, 0, loc)
			continue
		}
		if !parsed.hours.values[cur.Hour()] {
			// Step 1 hour forward aligned to top of hour.
			cur = time.UnixMilli((cur.UnixMilli()/3_600_000 + 1) * 3_600_000).In(loc)
			continue
		}
		if parsed.minutes.values[cur.Minute()] && cur.UnixMilli() > afterMs {
			return cur.UnixMilli(), nil
		}
		cur = cur.Add(time.Minute)
	}
	return 0, apierr.New("invalid_request", "Cron expression does not match any upcoming timestamp")
}

// ComputeNextDue computes the next fire time in Unix ms for intervalSeconds, cronExpr, or runAt.
func ComputeNextDue(intervalSeconds *int, cronExpr *string, runAt *int64, nowMs int64, timeZone string) (int64, error) {
	if intervalSeconds != nil && *intervalSeconds > 0 {
		return nowMs + int64(*intervalSeconds)*1000, nil
	}
	if cronExpr != nil && strings.TrimSpace(*cronExpr) != "" {
		return NextCronDue(*cronExpr, nowMs, timeZone)
	}
	if runAt != nil && *runAt > 0 {
		return *runAt, nil
	}
	return 0, apierr.New("invalid_request", "Provide intervalSeconds, cron/cronExpr, or runAt")
}
