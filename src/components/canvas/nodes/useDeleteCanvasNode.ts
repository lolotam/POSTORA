import { useCallback } from "react";
import { useReactFlow } from "@xyflow/react";
import { filterDeletedNodes, filterIncidentEdges } from "@/lib/canvas/snapshot";

/** Returns a stable callback that removes `nodeId` and all edges incident to it. */
export function useDeleteCanvasNode(nodeId: string): () => void {
  const { setNodes, setEdges } = useReactFlow();

  return useCallback(() => {
    const targetIds = [nodeId];
    setNodes((nodes) => filterDeletedNodes(nodes, targetIds));
    setEdges((edges) => filterIncidentEdges(edges, targetIds));
  }, [nodeId, setNodes, setEdges]);
}
