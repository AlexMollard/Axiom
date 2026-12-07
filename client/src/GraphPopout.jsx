import React, { useEffect } from 'react';
import WorkspaceGraph from './WorkspaceGraph.jsx';
import { focusMainRoute, isDesktop } from './desktop-bridge.mjs';

// The popped-out 3D graph, for a second monitor: the graph alone, Cinematic and the activity log on.
// It only reads, so opening a note hands it to the main window instead of navigating here.
export default function GraphPopout() {
  const project = new URLSearchParams(location.search).get('project') || '__all';
  const label = project === '__all' ? 'All vaults' : project;
  useEffect(() => { document.title = `${label} · Axiom graph`; }, [label]);
  const openNote = path => {
    const url = '/?note=' + encodeURIComponent(path);
    if (isDesktop()) focusMainRoute(url);
    else window.open(url, '_blank', 'noopener');
  };
  return <div className="graph-popout"><WorkspaceGraph popout project={project} label={label} onOpenNote={openNote} /></div>;
}
