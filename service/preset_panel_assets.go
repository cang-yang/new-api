package service

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"

	_ "golang.org/x/image/webp"
)

const MaxPanelAssets = 6

var panelAssetSlots = make(chan struct{}, 2)

func panelAssetExtension(raw string) string {
	u, err := validatePresetModuleURL(raw)
	if err != nil {
		return ""
	}
	switch ext := strings.ToLower(path.Ext(u.Path)); ext {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".ttf", ".otf", ".woff", ".woff2":
		return ext[1:]
	}
	return ""
}

// Do not trust Content-Type or return arbitrary bytes (including SVG/HTML)
// to the panel. The browser still validates and decodes each font.
func panelAssetType(ext string, data []byte) string {
	if len(data) < 12 {
		return ""
	}
	switch ext {
	case "png", "gif", "jpg", "jpeg", "webp":
		if ext == "jpg" {
			ext = "jpeg"
		}
		size, format, err := image.DecodeConfig(bytes.NewReader(data))
		if err == nil && format == ext && size.Width > 0 && size.Height > 0 && size.Width <= 4096 && size.Height <= 4096 {
			return "image/" + format
		}
	case "woff", "woff2":
		magic := string(data[:4])
		if len(data) >= 48 && int(binary.BigEndian.Uint32(data[8:12])) == len(data) &&
			((ext == "woff" && magic == "wOFF") || (ext == "woff2" && magic == "wOF2")) {
			return "font/" + ext
		}
	case "ttf", "otf":
		magic := string(data[:4])
		count := int(binary.BigEndian.Uint16(data[4:6]))
		if count > 0 && len(data) >= 12+16*count &&
			((ext == "ttf" && magic == "\x00\x01\x00\x00") || (ext == "otf" && magic == "OTTO")) {
			return "font/" + ext
		}
	}
	return ""
}

// Fetch a bounded batch when an editor opens a panel. Missing artwork must
// never stop a script, or trigger network calls during inference.
func PreparePanelAssets(ctx context.Context, urls []string) map[string]string {
	result := make(map[string]string)
	if len(urls) == 0 || len(urls) > MaxPanelAssets {
		return result
	}
	select {
	case panelAssetSlots <- struct{}{}:
		defer func() { <-panelAssetSlots }()
	default:
		return result
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	// Enforce the site's IP filters on the exact address selected by the
	// public-only module dialer, without performing another DNS lookup.
	protection, enabled, err := currentFetchProtection()
	if err != nil {
		return result
	}
	client := newPresetModuleClient(nil, func(ctx context.Context, network, address string) (net.Conn, error) {
		if enabled && protection.ApplyIPFilterForDomain {
			ip, _, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			if err := protection.ValidateResolvedIP(ip, net.ParseIP(ip)); err != nil {
				return nil, err
			}
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	})
	defer client.CloseIdleConnections()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	const fileLimit = 4 << 20
	remaining := 6 << 20
	var mu sync.Mutex
	var wg sync.WaitGroup
	seen := map[string]bool{}
	for _, raw := range urls {
		ext := panelAssetExtension(raw)
		if seen[raw] || ext == "" || validateURLWithCurrentFetchSetting(raw, false) != nil {
			continue
		}
		seen[raw] = true
		wg.Go(func() {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
			if err != nil {
				return
			}
			resp, err := client.Do(req)
			if err != nil {
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK || resp.ContentLength > fileLimit {
				return
			}
			data, err := io.ReadAll(io.LimitReader(resp.Body, fileLimit+1))
			if err != nil || len(data) > fileLimit {
				return
			}
			kind := panelAssetType(ext, data)
			if kind == "" {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if len(data) <= remaining {
				remaining -= len(data)
				result[raw] = "data:" + kind + ";base64," + base64.StdEncoding.EncodeToString(data)
			}
		})
	}
	wg.Wait()
	return result
}
