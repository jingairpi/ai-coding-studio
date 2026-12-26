package gangscheduler

import (
	"errors"
	"sort"
	"sync"
)

var ErrInsufficientCapacity = errors.New("insufficient healthy GPU capacity")

type GangScheduler struct {
	mu          sync.Mutex
	nodes       []*GpuNode
	nodeByID    map[string]*GpuNode
	quota       *QuotaManager
	allocations map[string]*Allocation
}

func NewGangScheduler(nodes []*GpuNode, quota *QuotaManager) *GangScheduler {
	byID := make(map[string]*GpuNode, len(nodes))
	for _, n := range nodes {
		byID[n.ID] = n
	}
	return &GangScheduler{
		nodes:       nodes,
		nodeByID:    byID,
		quota:       quota,
		allocations: make(map[string]*Allocation),
	}
}

func (s *GangScheduler) Schedule(job JobSpec) (*Allocation, []string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := s.quota.Reserve(job.TenantID, job.NumGPUs); err != nil {
		return nil, nil, err
	}

	plan, ok := PlanPlacement(s.nodes, job.NumGPUs)
	var victims []*Allocation

	if !ok && job.Priority == PriorityReserved {
		// Simulate Spot preemption on cloned node snapshots before mutating live cluster state
		simNodes := make([]*GpuNode, len(s.nodes))
		simByID := make(map[string]*GpuNode, len(s.nodes))
		for i, n := range s.nodes {
			cp := *n
			simNodes[i] = &cp
			simByID[cp.ID] = &cp
		}

		var spotCandidates []*Allocation
		for _, alloc := range s.allocations {
			if alloc.Priority == PrioritySpot {
				spotCandidates = append(spotCandidates, alloc)
			}
		}
		sort.Slice(spotCandidates, func(i, j int) bool {
			return spotCandidates[i].JobID < spotCandidates[j].JobID
		})

		for _, victim := range spotCandidates {
			for nid, cnt := range victim.ByNode {
				simByID[nid].FreeGPUs += cnt
			}
			victims = append(victims, victim)
			plan, ok = PlanPlacement(simNodes, job.NumGPUs)
			if ok {
				break
			}
		}
	}

	if !ok {
		// Atomic rollback: release reserved quota and evict zero Spot jobs
		s.quota.Release(job.TenantID, job.NumGPUs)
		return nil, nil, ErrInsufficientCapacity
	}

	// Commit chosen Spot evictions atomically
	var evicted []string
	for _, victim := range victims {
		for nid, cnt := range victim.ByNode {
			s.nodeByID[nid].FreeGPUs += cnt
		}
		s.quota.Release(victim.TenantID, victim.TotalGPUs)
		delete(s.allocations, victim.JobID)
		evicted = append(evicted, victim.JobID)
	}

	for nid, cnt := range plan {
		s.nodeByID[nid].FreeGPUs -= cnt
	}
	alloc := &Allocation{JobID: job.ID, TenantID: job.TenantID, Priority: job.Priority, ByNode: plan, TotalGPUs: job.NumGPUs}
	s.allocations[job.ID] = alloc
	return alloc, evicted, nil
}

func (s *GangScheduler) ActiveJobs() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.allocations)
}
