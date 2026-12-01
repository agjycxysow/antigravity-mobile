package qr

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

func TestMatrixAndQuietZone(t *testing.T) {
	cases := []struct {
		text string
		size int
		hash string
	}{
		{"HELLO WORLD", 21, "88031f93fe3eec1408ef4170066d05e4aeab464a425ad5724d0bd638a9dda979"},
		{strings.Repeat("x", 260), 57, "df689506a902970a1bbe8cd45c40d565ff59cab39f10efb508fbf4230db7eef2"},
		{strings.Repeat("y", 310), 61, "9e711eac13ba6dbafa0b2b54c11fac0a045a15387353b6e72e83f84ed0918b26"},
	}
	for _, c := range cases {
		matrix, err := Encode(c.text)
		if err != nil || len(matrix) != c.size {
			t.Fatalf("Length %d: size %d, %v", len(c.text), len(matrix), err)
		}
		h := sha256.New()
		for _, row := range matrix {
			for _, value := range row {
				b := byte(0)
				if value {
					b = 1
				}
				h.Write([]byte{b})
			}
		}
		if actual := hex.EncodeToString(h.Sum(nil)); actual != c.hash {
			t.Errorf("Length %d: matrix hash %s", len(c.text), actual)
		}
	}
	render, err := Render("HELLO WORLD")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(render, "\n")
	if len(lines) != 15 || lines[0] != strings.Repeat("█", 29) || lines[1] != lines[0] ||
		!strings.HasPrefix(lines[3], "████") || !strings.ContainsAny(render, "▀▄") {
		t.Fatal("Incorrect quiet zone or half-block renderer")
	}
	if _, err := Encode(strings.Repeat("x", 322)); err == nil {
		t.Fatal("Accepted a payload larger than version 11-L")
	}
}
