// Package agymobile contains the gateway's embedded assets.
package agymobile

import "embed"

const Version = "0.4.0"

//go:embed all:web
var WebFS embed.FS

//go:embed fallback-userscript/antigravity-mobile.user.js fallback-userscript/antigravity-mobile-engine.js
var FallbackFS embed.FS
