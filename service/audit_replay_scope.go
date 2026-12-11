package service

import (
	"context"
	"net/http"

	"github.com/gin-gonic/gin"
)

// The diagnostic restriction exists only on an internally dispatched Go request.
// It is deliberately not representable by a URL, header or client-supplied JSON.
type auditReplayChannelKey struct{}

func WithAuditReplayChannel(r *http.Request, channel int) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), auditReplayChannelKey{}, channel))
}

func AuditReplayChannel(c *gin.Context) int {
	if c == nil || c.Request == nil {
		return 0
	}
	id, _ := c.Request.Context().Value(auditReplayChannelKey{}).(int)
	return id
}
