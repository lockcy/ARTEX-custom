package traffic

func ApplyAccessCookieCSRF(csrf AccessCookieCSRF, carried, targetCreds []HARHeader, body []byte) ([]HARHeader, []byte, bool) {
	h, b, reason := ApplyAccessCookieCSRFWithReason(csrf, carried, targetCreds, body)
	return h, b, reason == ""
}
