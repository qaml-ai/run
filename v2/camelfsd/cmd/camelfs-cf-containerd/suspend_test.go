package main

import "testing"

func TestProcessEffectiveUID(t *testing.T) {
	uid, err := processEffectiveUID("Name:\ttenant\nUid:\t0\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
	if err != nil || uid != 1000 {
		t.Fatalf("uid=%d error=%v", uid, err)
	}
	if _, err := processEffectiveUID("Name: kernel\n"); err == nil {
		t.Fatal("missing uid accepted")
	}
}
