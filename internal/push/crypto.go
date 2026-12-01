package push

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"time"
)

var base64url = base64.RawURLEncoding

func encrypt(publicKey, auth, payload []byte) ([]byte, error) {
	if len(payload) > 3993 {
		return nil, errors.New("Push payload is too large")
	}
	receiver, err := ecdh.P256().NewPublicKey(publicKey)
	if err != nil {
		return nil, err
	}
	sender, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	shared, err := sender.ECDH(receiver)
	if err != nil {
		return nil, err
	}
	var salt [16]byte
	if _, err := rand.Read(salt[:]); err != nil {
		return nil, err
	}
	senderPublic := sender.PublicKey().Bytes()
	info := append([]byte("WebPush: info\x00"), publicKey...)
	info = append(info, senderPublic...)
	ikm, err := hkdf.Key(sha256.New, shared, auth, string(info), 32)
	if err != nil {
		return nil, err
	}
	key, err := hkdf.Key(sha256.New, ikm, salt[:], "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt[:], "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	header := binary.BigEndian.AppendUint32(salt[:], 4096)
	header = append(header, byte(len(senderPublic)))
	header = append(header, senderPublic...)
	record := append(append([]byte(nil), payload...), 2)
	return gcm.Seal(header, nonce, record, nil), nil
}

func sign(key *ecdsa.PrivateKey, audience string, now time.Time) (string, error) {
	header := base64url.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`))
	claims, err := json.Marshal(map[string]any{"aud": audience, "exp": now.Add(12 * time.Hour).Unix(),
		"sub": "https://github.com/agjycxysow/antigravity-mobile"})
	if err != nil {
		return "", err
	}
	input := header + "." + base64url.EncodeToString(claims)
	hash := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, key, hash[:])
	if err != nil {
		return "", err
	}
	var signature [64]byte
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	return input + "." + base64url.EncodeToString(signature[:]), nil
}
