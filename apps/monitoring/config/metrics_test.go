package config

import (
	"testing"
	"time"
)

func TestRefreshIntervalNormalizesNonPositiveValues(t *testing.T) {
	cases := []struct {
		seconds int
		want    time.Duration
	}{
		{seconds: 0, want: DefaultRefreshRate * time.Second},
		{seconds: -15, want: DefaultRefreshRate * time.Second},
		{seconds: 15, want: 15 * time.Second},
	}

	for _, tc := range cases {
		if got := RefreshInterval(tc.seconds); got != tc.want {
			t.Errorf("RefreshInterval(%d) = %v, want %v", tc.seconds, got, tc.want)
		}
	}
}
