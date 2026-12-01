// Package qr renders ISO QR Model 2, level L, using byte mode.
package qr

import (
	"errors"
	"strings"
)

type layout struct {
	data, parity, blocks int
	centers              []int
}

var layouts = []layout{
	{19, 7, 1, nil}, {34, 10, 1, []int{6, 18}}, {55, 15, 1, []int{6, 22}},
	{80, 20, 1, []int{6, 26}}, {108, 26, 1, []int{6, 30}}, {136, 18, 2, []int{6, 34}},
	{156, 20, 2, []int{6, 22, 38}}, {194, 24, 2, []int{6, 24, 42}},
	{232, 30, 2, []int{6, 26, 46}}, {274, 18, 4, []int{6, 28, 50}}, {324, 20, 4, []int{6, 30, 54}},
}

func multiply(x, y byte) byte {
	var product byte
	for y != 0 {
		if y&1 != 0 {
			product ^= x
		}
		high := x & 128
		x <<= 1
		if high != 0 {
			x ^= 0x1d
		}
		y >>= 1
	}
	return product
}

func parity(data []byte, degree int) []byte {
	poly := make([]byte, degree+1)
	poly[0] = 1
	root := byte(1)
	for i := range degree {
		for j := i; j >= 0; j-- {
			poly[j+1] ^= multiply(poly[j], root)
		}
		root = multiply(root, 2)
	}
	dividend := make([]byte, len(data)+degree)
	copy(dividend, data)
	for i := range data {
		factor := dividend[i]
		for j, v := range poly {
			dividend[i+j] ^= multiply(factor, v)
		}
	}
	return dividend[len(data):]
}

func codewords(data []byte, version int) []byte {
	l := layouts[version-1]
	bits := make([]byte, 0, l.data*8)
	appendBits := func(value, width int) {
		for i := width - 1; i >= 0; i-- {
			bits = append(bits, byte(value>>i&1))
		}
	}
	appendBits(4, 4)
	lengthBits := 8
	if version >= 10 {
		lengthBits = 16
	}
	appendBits(len(data), lengthBits)
	for _, b := range data {
		appendBits(int(b), 8)
	}
	appendBits(0, min(4, l.data*8-len(bits)))
	appendBits(0, (8-len(bits)%8)%8)
	words := make([]byte, 0, l.data)
	for i := 0; i < len(bits); i += 8 {
		var b byte
		for _, bit := range bits[i : i+8] {
			b = b*2 + bit
		}
		words = append(words, b)
	}
	for i := 0; len(words) < l.data; i++ {
		words = append(words, []byte{0xec, 0x11}[i%2])
	}
	blocks, checks := make([][]byte, l.blocks), make([][]byte, l.blocks)
	offset := 0
	for i := range blocks {
		length := l.data / l.blocks
		if i >= l.blocks-l.data%l.blocks {
			length++
		}
		blocks[i] = words[offset : offset+length]
		checks[i] = parity(blocks[i], l.parity)
		offset += length
	}
	result := make([]byte, 0, l.data+l.parity*l.blocks)
	for _, group := range [][][]byte{blocks, checks} {
		for j := range len(group[len(group)-1]) {
			for _, block := range group {
				if j < len(block) {
					result = append(result, block[j])
				}
			}
		}
	}
	return result
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

func Encode(text string) ([][]bool, error) {
	version := 0
	for i, l := range layouts {
		bits := 12
		if i >= 9 {
			bits = 20
		}
		if len(text)*8+bits <= l.data*8 {
			version = i + 1
			break
		}
	}
	if version == 0 {
		return nil, errors.New("QR payload exceeds version 11-L")
	}
	size := 17 + 4*version
	grid, reserved := make([][]bool, size), make([][]bool, size)
	for i := range grid {
		grid[i] = make([]bool, size)
		reserved[i] = make([]bool, size)
	}
	set := func(x, y int, bit bool) {
		if x >= 0 && y >= 0 && x < size && y < size {
			grid[y][x], reserved[y][x] = bit, true
		}
	}
	for i := range size {
		set(i, 6, i%2 == 0)
		set(6, i, i%2 == 0)
	}
	for _, point := range [][2]int{{3, 3}, {size - 4, 3}, {3, size - 4}} {
		for dy := -4; dy <= 4; dy++ {
			for dx := -4; dx <= 4; dx++ {
				d := max(abs(dx), abs(dy))
				set(point[0]+dx, point[1]+dy, d != 2 && d != 4)
			}
		}
	}
	centers := layouts[version-1].centers
	for _, x := range centers {
		for _, y := range centers {
			last := centers[len(centers)-1]
			if x == 6 && (y == 6 || y == last) || y == 6 && x == last {
				continue
			}
			for dy := -2; dy <= 2; dy++ {
				for dx := -2; dx <= 2; dx++ {
					set(x+dx, y+dy, max(abs(dx), abs(dy)) != 1)
				}
			}
		}
	}
	if version >= 7 {
		rem := version
		for range 12 {
			rem = (rem << 1) ^ ((rem >> 11) * 0x1f25)
		}
		value := version<<12 | rem
		for i := range 18 {
			a, b := size-11+i%3, i/3
			set(a, b, value>>i&1 != 0)
			set(b, a, value>>i&1 != 0)
		}
	}
	// The protected format bits specify level L and mask 0.
	flag := func(i int) bool { return 0x77c4>>i&1 != 0 }
	for i := range 6 {
		set(8, i, flag(i))
	}
	set(8, 7, flag(6))
	set(8, 8, flag(7))
	set(7, 8, flag(8))
	for i := 9; i < 15; i++ {
		set(14-i, 8, flag(i))
	}
	for i := range 8 {
		set(size-1-i, 8, flag(i))
	}
	for i := 8; i < 15; i++ {
		set(8, size-15+i, flag(i))
	}
	set(8, size-8, true)
	data := codewords([]byte(text), version)
	index, up := 0, true
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right--
		}
		for row := range size {
			for x := right; x >= right-1; x-- {
				y := row
				if up {
					y = size - 1 - row
				}
				if reserved[y][x] {
					continue
				}
				bit := index/8 < len(data) && data[index/8]>>(7-index%8)&1 != 0
				grid[y][x] = bit != ((x+y)%2 == 0)
				index++
			}
		}
		up = !up
	}
	return grid, nil
}

func Render(text string) (string, error) {
	grid, err := Encode(text)
	if err != nil {
		return "", err
	}
	size := len(grid) + 8
	light := func(x, y int) bool {
		return x < 4 || y < 4 || x >= size-4 || y >= size-4 || !grid[y-4][x-4]
	}
	var b strings.Builder
	symbols := []rune{' ', '▀', '▄', '█'}
	for y := 0; y < size; y += 2 {
		if y > 0 {
			b.WriteByte('\n')
		}
		for x := range size {
			bits := 0
			if light(x, y) {
				bits |= 1
			}
			if light(x, y+1) {
				bits |= 2
			}
			b.WriteRune(symbols[bits])
		}
	}
	return b.String(), nil
}
