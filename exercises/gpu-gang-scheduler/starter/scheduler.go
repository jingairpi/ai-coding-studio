package gangscheduler

import (
	"errors"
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
	var evicted []string

	if !ok && job.Priority == PriorityReserved {
		for id, alloc := range s.allocations {
			if alloc.Priority == PrioritySpot {
				for nid, cnt := range alloc.ByNode {
					s.nodeByID[nid].FreeGPUs += cnt
				}
				s.quota.Release(alloc.TenantID, alloc.TotalGPUs)
				delete(s.allocations, id)
				evicted = append(evicted, id)
				plan, ok = PlanPlacement(s.nodes, job.NumGPUs)
				if ok {
					break
				}
			}
		}
	}

	if !ok {
		return nil, evicted, ErrInsufficientCapacity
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
