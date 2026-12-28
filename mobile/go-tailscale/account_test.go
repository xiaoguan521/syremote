package syremotets

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAccountAPIRequest_SuccessAndErrorParsing(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/syremote/api/health":
			_, _ = w.Write([]byte(`{"enabled":true,"requireInviteCode":false,"version":"1"}`))
		case "/syremote/api/assist/connect":
			if r.Header.Get("Authorization") != "Bearer test-tok" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"请先登录","errorCode":"UNAUTHORIZED"}`))
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"验证码错误，请重新输入","errorCode":"INVALID_CODE"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	// 1. Health check success
	raw, err := AccountAPIRequest("GET", ts.URL, "/health", "", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var env accountAPIEnvelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if !env.OK || env.Status != 200 {
		t.Fatalf("expected ok=true status=200, got %+v", env)
	}

	// 2. Structured INVALID_CODE error propagation
	raw, err = AccountAPIRequest("POST", ts.URL, "/assist/connect", "test-tok", `{"partnerId":"495836426","code":"000000"}`)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	env = accountAPIEnvelope{}
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if env.OK || env.ErrorCode != "INVALID_CODE" || env.Error != "验证码错误，请重新输入" {
		t.Fatalf("unexpected error envelope: %+v", env)
	}

	// 3. Reject non-HTTPS non-loopback server URLs
	raw, err = AccountAPIRequest("GET", "http://evil.example.com", "/health", "", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	env = accountAPIEnvelope{}
	_ = json.Unmarshal([]byte(raw), &env)
	if env.OK || env.ErrorCode != "INVALID_SERVER" {
		t.Fatalf("expected INVALID_SERVER for http non-loopback, got %+v", env)
	}
}
