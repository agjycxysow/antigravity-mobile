package config

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

type Listen struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	PublicURL     string `json:"publicUrl,omitempty"`
	TSNet         bool   `json:"tsnet,omitempty"`
	TSNetHostname string `json:"tsnetHostname,omitempty"`
}

type Config struct {
	Listen
	HomeDir, Gemini, Source string
}

var hostname = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)
var remoteID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func ValidateTSNetHostname(name string) error {
	if !hostname.MatchString(name) {
		return errors.New("Invalid Tailscale hostname")
	}
	return nil
}

func ParsePort(value string) (int, error) {
	port, err := strconv.Atoi(value)
	if err != nil || port < 0 || port > 65535 || strings.HasPrefix(value, "+") || strings.HasPrefix(value, "-") {
		return 0, errors.New("Invalid port")
	}
	return port, nil
}

func NormalizePublicURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	invalid := errors.New("Public URL must use http:// or https:// without embedded credentials")
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(raw, "\\") ||
		strings.ContainsFunc(raw, unicode.IsSpace) || (u.Scheme != "http" && u.Scheme != "https") {
		return "", invalid
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port := u.Port(); port != "" {
		number, err := ParsePort(port)
		if err != nil {
			return "", invalid
		}
		if !(u.Scheme == "http" && number == 80 || u.Scheme == "https" && number == 443) {
			host += ":" + strconv.Itoa(number)
		}
	}
	return u.Scheme + "://" + host, nil
}

func Load() (Config, error) {
	userHome, err := os.UserHomeDir()
	if err != nil {
		return Config{}, err
	}
	dir := os.Getenv("AGY_MOBILE_HOME")
	if dir == "" {
		dir = filepath.Join(userHome, ".antigravity-mobile")
	}
	dir, err = filepath.Abs(dir)
	if err != nil {
		return Config{}, err
	}
	c := Config{HomeDir: dir, Gemini: filepath.Join(userHome, ".gemini"),
		Listen: Listen{Host: "0.0.0.0", Port: 18421, TSNetHostname: "agy-mobile"}}
	listen, err := store.Child(dir, "listen.json")
	if err != nil {
		return c, err
	}
	if err := store.ReadJSON(listen, &c.Listen); err != nil && !os.IsNotExist(err) {
		return c, err
	}
	if c.Host == "" {
		c.Host = "0.0.0.0"
	}
	if c.TSNetHostname == "" {
		c.TSNetHostname = "agy-mobile"
	}
	if host := os.Getenv("HOST"); host != "" {
		c.Host = host
	}
	if port, ok := os.LookupEnv("PORT"); ok {
		c.Port, err = ParsePort(port)
		if err != nil {
			return c, err
		}
	}
	if c.Port < 0 || c.Port > 65535 {
		return c, errors.New("Invalid port")
	}
	c.Source = os.Getenv("AGY_APP_DATA_DIR")
	if c.Source == "" {
		c.Source = "antigravity-cli"
		if _, err := os.Stat(filepath.Join(c.Gemini, "antigravity")); err == nil {
			c.Source = "antigravity"
		}
	}
	if !store.IsValidID(c.Source) {
		return c, errors.New("Invalid AGY_APP_DATA_DIR")
	}
	if raw, ok := os.LookupEnv("AGY_MOBILE_PUBLIC_URL"); ok {
		c.PublicURL = raw
	}
	c.PublicURL, err = NormalizePublicURL(c.PublicURL)
	if err != nil {
		return c, err
	}
	c.TSNet = os.Getenv("AGY_MOBILE_TSNET") == "1"
	if name := os.Getenv("AGY_MOBILE_TSNET_HOSTNAME"); name != "" {
		c.TSNetHostname = name
	}
	return c, ValidateTSNetHostname(c.TSNetHostname)
}

func LoadOrCreateSecrets(dir string) (string, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	file, err := store.Child(dir, "secrets.json")
	if err != nil {
		return "", err
	}
	var data struct {
		SigningKey string `json:"signingKey"`
	}
	err = store.ReadJSON(file, &data)
	if os.IsNotExist(err) {
		key := make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return "", err
		}
		data.SigningKey = hex.EncodeToString(key)
		bytes, err := json.Marshal(data)
		if err != nil {
			return "", err
		}
		if err := store.Write(file, bytes, 0600, true); err != nil && !os.IsExist(err) {
			return "", err
		}
		if err := store.ReadJSON(file, &data); err != nil {
			return "", err
		}
	} else if err != nil {
		return "", err
	}
	key, err := hex.DecodeString(data.SigningKey)
	if err != nil || len(key) != 32 || data.SigningKey != strings.ToLower(data.SigningKey) {
		return "", errors.New("Invalid secrets file")
	}
	return data.SigningKey, os.Chmod(file, 0600)
}

var physical = regexp.MustCompile(`^(en[0-9]|wlan|eth|ens|eno|enp|wlp)`)
var virtual = regexp.MustCompile(`^(utun|bridge|docker|veth|awdl|llw)`)

func DetectLanAddresses() []string {
	type candidate struct {
		address string
		rank    int
	}
	var candidates []candidate
	ifaces, _ := net.Interfaces()
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			ip, err := netip.ParsePrefix(addr.String())
			if err != nil || !ip.Addr().Is4() || !ip.Addr().IsGlobalUnicast() {
				continue
			}
			rank := 0
			if !physical.MatchString(iface.Name) {
				rank++
			}
			if !ip.Addr().IsPrivate() {
				rank++
			}
			if virtual.MatchString(iface.Name) || strings.HasPrefix(ip.Addr().String(), "198.18.") {
				rank = 4
			}
			candidates = append(candidates, candidate{ip.Addr().String(), rank})
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool { return candidates[i].rank < candidates[j].rank })
	result := make([]string, 0, len(candidates))
	for _, c := range candidates {
		result = append(result, c.address)
	}
	return result
}

type VPN struct{ DNSName, IPv4 string }

func DetectTailscale() VPN {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	data, err := exec.CommandContext(ctx, "tailscale", "status", "--json").Output()
	var status struct {
		BackendState string
		Self         struct {
			DNSName      string
			TailscaleIPs []string
		}
	}
	if err != nil || json.Unmarshal(data, &status) != nil || status.BackendState != "Running" {
		return VPN{}
	}
	var vpn VPN
	if name := strings.TrimSuffix(status.Self.DNSName, "."); name != "" {
		valid := true
		for _, label := range strings.Split(name, ".") {
			valid = valid && hostname.MatchString(label)
		}
		if valid {
			vpn.DNSName = name
		}
	}
	for _, raw := range status.Self.TailscaleIPs {
		if ip, err := netip.ParseAddr(raw); err == nil && ip.Is4() && strings.HasPrefix(raw, "100.") {
			vpn.IPv4 = raw
			break
		}
	}
	return vpn
}

func PairingOrigin(c Listen) string {
	if c.PublicURL != "" {
		return c.PublicURL
	}
	host := c.Host
	if host == "0.0.0.0" || host == "::" || host == "" {
		if addresses := DetectLanAddresses(); len(addresses) > 0 {
			host = addresses[0]
		} else {
			host, _ = os.Hostname()
		}
	}
	return "http://" + net.JoinHostPort(host, strconv.Itoa(c.Port))
}

func ReadFallbackRemoteURL(c Config, sessionID string) string {
	instance := os.Getenv("AGY_REMOTE_INSTANCE_ID")
	if instance == "" {
		var settings struct{ RemoteControlHostname string }
		if store.ReadJSON(filepath.Join(c.Gemini, c.Source, "settings.json"), &settings) == nil {
			instance = settings.RemoteControlHostname
		}
	}
	base := "https://antigravity.google.com/"
	if !remoteID.MatchString(instance) {
		return base
	}
	base += "r/" + instance
	if sessionID != "" {
		base += "?p=" + url.QueryEscape("c/"+sessionID)
	}
	return base
}

func (c Config) Brain(source string) string { return filepath.Join(c.Gemini, source, "brain") }
func (c Listen) Address() string            { return net.JoinHostPort(c.Host, fmt.Sprint(c.Port)) }
