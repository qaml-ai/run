package schedule

import (
	"testing"
	"time"
)

func TestParseAndNextCronDue(t *testing.T) {
	norm, err := ValidateCronExpression("  */15   9-17  * * 1-5 ")
	if err != nil {
		t.Fatalf("ValidateCronExpression: %v", err)
	}
	if norm != "*/15 9-17 * * 1-5" {
		t.Fatalf("unexpected normalized cron: %q", norm)
	}

	for _, bad := range []string{"", "* * *", "60 * * * *", "* * 31 2 *", "*/0 * * * *", "abc * * * *"} {
		if _, err := ValidateCronExpression(bad); err == nil {
			t.Fatalf("expected invalid cron %q to fail", bad)
		}
	}

	if _, _, err := ValidateTimeZone("Invalid/Zone_XYZ"); err == nil {
		t.Fatal("expected invalid timezone to fail")
	}

	// Standard match: Friday 2026-01-02 10:05 UTC -> 10:15 UTC
	after := time.Date(2026, 1, 2, 10, 5, 0, 0, time.UTC).UnixMilli()
	next, err := NextCronDue("*/15 9-17 * * 1-5", after, "UTC")
	if err != nil {
		t.Fatalf("NextCronDue: %v", err)
	}
	want := time.Date(2026, 1, 2, 10, 15, 0, 0, time.UTC).UnixMilli()
	if next != want {
		t.Fatalf("next = %v, want %v", time.UnixMilli(next).UTC(), time.UnixMilli(want).UTC())
	}

	// DST spring-forward in America/Chicago: 2026-03-08 01:30 CST -> 02:00 jumps to 03:00 CDT.
	// Schedule "30 2 * * *" shouldn't hang; Go time skips 02:30 or resolves next valid occurrence on 2026-03-09 02:30 CDT.
	chi, err := time.LoadLocation("America/Chicago")
	if err != nil {
		t.Fatal(err)
	}
	dstBefore := time.Date(2026, 3, 8, 1, 30, 0, 0, chi).UnixMilli()
	dstNext, err := NextCronDue("30 2 * * *", dstBefore, "America/Chicago")
	if err != nil {
		t.Fatalf("NextCronDue DST: %v", err)
	}
	gotLocal := time.UnixMilli(dstNext).In(chi)
	if gotLocal.Day() != 9 || gotLocal.Hour() != 2 || gotLocal.Minute() != 30 {
		t.Fatalf("expected DST skipped 02:30 to fire next day 02:30, got %v", gotLocal)
	}

	// DOW 7 mapped to Sunday (0): Saturday 2026-01-03 -> Sunday 2026-01-04 08:00 UTC
	sat := time.Date(2026, 1, 3, 20, 0, 0, 0, time.UTC).UnixMilli()
	sunNext, err := NextCronDue("0 8 * * 7", sat, "UTC")
	if err != nil {
		t.Fatalf("NextCronDue DOW 7: %v", err)
	}
	sunGot := time.UnixMilli(sunNext).UTC()
	if sunGot.Weekday() != time.Sunday || sunGot.Hour() != 8 || sunGot.Minute() != 0 {
		t.Fatalf("expected Sunday 08:00 UTC, got %v", sunGot)
	}
}
