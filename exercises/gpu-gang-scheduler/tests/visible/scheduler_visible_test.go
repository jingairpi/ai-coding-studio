package gangscheduler

import "testing"

func TestNVLinkSingleNodePreferenceAndHealthFilter(t *testing.T) {
	nodes := []*GpuNode{
		{ID: "n-bad", RackID: "r1", TotalGPUs: 8, FreeGPUs: 8, Health: HealthXIDError},
		{ID: "n-frag", RackID: "r1", TotalGPUs: 8, FreeGPUs: 4, Health: HealthReady},
		{ID: "n-full", RackID: "r1", TotalGPUs: 8, FreeGPUs: 8, Health: HealthReady},
	}
	s := NewGangScheduler(nodes, NewQuotaManager(map[string]int{"t1": 16}))
	alloc, _, err := s.Schedule(JobSpec{ID: "j1", TenantID: "t1", NumGPUs: 8, Priority: PriorityOnDemand})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(alloc.ByNode) != 1 || alloc.ByNode["n-full"] != 8 {
		t.Fatalf("expected all 8 GPUs on n-full (NVLink locality), got %+v", alloc.ByNode)
	}
}
