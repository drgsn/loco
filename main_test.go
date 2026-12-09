package main

import "testing"

func TestRequireLoopback(t *testing.T) {
	cases := []struct {
		addr string
		ok   bool
	}{
		{"127.0.0.1:4777", true},
		{"[::1]:0", true},
		{"localhost:4777", true},
		{"0.0.0.0:4777", false},
		{":4777", false},
		{"192.168.1.5:4777", false},
		{"4777", false},
	}
	for _, c := range cases {
		if err := requireLoopback(c.addr); (err == nil) != c.ok {
			t.Errorf("requireLoopback(%q) error = %v, want ok=%v", c.addr, err, c.ok)
		}
	}
}
