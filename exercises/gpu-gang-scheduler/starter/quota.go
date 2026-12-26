package gangscheduler

import "errors"

var ErrQuotaExceeded = errors.New("tenant GPU quota exceeded")

type QuotaManager struct {
	limits map[string]int
	used   map[string]int
}

func NewQuotaManager(limits map[string]int) *QuotaManager {
	cp := make(map[string]int, len(limits))
	for k, v := range limits {
		cp[k] = v
	}
	return &QuotaManager{limits: cp, used: make(map[string]int)}
}

func (q *QuotaManager) Reserve(tenantID string, gpus int) error {
	limit, ok := q.limits[tenantID]
	if ok && q.used[tenantID]+gpus > limit {
		return ErrQuotaExceeded
	}
	q.used[tenantID] += gpus
	return nil
}

func (q *QuotaManager) Release(tenantID string, gpus int) {
	q.used[tenantID] -= gpus
	if q.used[tenantID] < 0 {
		q.used[tenantID] = 0
	}
}

func (q *QuotaManager) Used(tenantID string) int {
	return q.used[tenantID]
}
