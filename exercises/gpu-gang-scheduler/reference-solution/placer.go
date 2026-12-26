package gangscheduler

// PlanPlacement computes a node->gpuCount map for a gang job without mutating nodes.
// Only considers HealthReady nodes and prefers single-node NVLink locality whenever possible.
func PlanPlacement(nodes []*GpuNode, requested int) (map[string]int, bool) {
	if requested <= 0 {
		return map[string]int{}, true
	}
	// 1. Prefer a single healthy node that fits the entire gang request (best-fit smallest sufficient free count)
	var bestSingle *GpuNode
	for _, n := range nodes {
		if n.Health != HealthReady || n.FreeGPUs < requested {
			continue
		}
		if bestSingle == nil || n.FreeGPUs < bestSingle.FreeGPUs {
			bestSingle = n
		}
	}
	if bestSingle != nil {
		return map[string]int{bestSingle.ID: requested}, true
	}

	// 2. Fallback to multi-node packing across healthy nodes only
	plan := make(map[string]int)
	remaining := requested
	for _, n := range nodes {
		if n.Health != HealthReady || n.FreeGPUs <= 0 {
			continue
		}
		take := n.FreeGPUs
		if take > remaining {
			take = remaining
		}
		plan[n.ID] = take
		remaining -= take
		if remaining == 0 {
			return plan, true
		}
	}
	return nil, false
}
