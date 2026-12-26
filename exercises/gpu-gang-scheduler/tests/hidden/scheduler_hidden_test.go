package gangscheduler

import "testing"

func TestAtomicRollbackOnFailedPreemptionAndQuota(t *testing.T) {
	nodes := []*GpuNode{
		{ID: "n1", RackID: "r1", TotalGPUs: 8, FreeGPUs: 8, Health: HealthReady},
	}
	qm := NewQuotaManager(map[string]int{"spot-t": 8, "res-t": 16})
	s := NewGangScheduler(nodes, qm)
	if _, _, err := s.Schedule(JobSpec{ID: "spot-1", TenantID: "spot-t", NumGPUs: 4, Priority: PrioritySpot}); err != nil {
		t.Fatalf("spot schedule failed: %v", err)
	}
	// Request 16 GPUs (cluster only has 8 total): MUST fail AND keep spot-1 alive AND leak 0 quota!
	if _, evicted, err := s.Schedule(JobSpec{ID: "res-too-big", TenantID: "res-t", NumGPUs: 16, Priority: PriorityReserved}); err == nil {
		t.Fatal("expected insufficient capacity error")
	} else if len(evicted) != 0 {
		t.Fatalf("expected 0 evicted spot jobs on failed preemption, got %v", evicted)
	}
	if s.ActiveJobs() != 1 {
		t.Fatalf("expected spot-1 to remain active, active=%d", s.ActiveJobs())
	}
	if qm.Used("res-t") != 0 {
		t.Fatalf("quota leaked for res-t: used=%d", qm.Used("res-t"))
	}
}
