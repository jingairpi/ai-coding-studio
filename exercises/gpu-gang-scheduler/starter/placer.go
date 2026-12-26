package gangscheduler

// PlanPlacement computes a node->gpuCount map for a gang job without mutating nodes.
func PlanPlacement(nodes []*GpuNode, requested int) (map[string]int, bool) {
	plan := make(map[string]int)
	remaining := requested
	for _, n := range nodes {
		if n.FreeGPUs <= 0 {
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
