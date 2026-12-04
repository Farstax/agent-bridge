import { it, vi } from 'vitest';
const diagnostics=vi.hoisted(()=>({errors:{} as Record<string,number>,empty:{} as Record<string,number>}));
vi.mock('node:fs',async(original)=>{
 const fs=await original<typeof import('node:fs')>();
 return {...fs,readFileSync:(path:Parameters<typeof fs.readFileSync>[0],...args:any[])=>{
  const name=typeof path==='string'?path.match(/^\/proc\/\d+\/(stat|status|environ|limits)$/)?.[1]:undefined;
  try { const result=(fs.readFileSync as any)(path,...args);if(name&&(name==='stat'||name==='status'||name==='limits')&&!String(result).length)diagnostics.empty[name]=(diagnostics.empty[name]??0)+1;return result; }
  catch(e){if(name){const key=`${name}:${(e as NodeJS.ErrnoException).code??'unknown'}`;diagnostics.errors[key]=(diagnostics.errors[key]??0)+1;}throw e;}
 }};
});
import { getRunOwnedProcessState } from '../src/runOwnedProcesses.js';
it('reports process-scan diagnostics without process contents',()=>{
 const states:Record<string,number>={};for(let i=0;i<50;i++){const state=getRunOwnedProcessState('diagnostic-nonexistent');states[state]=(states[state]??0)+1;}
 console.log('PROCESS_SCAN_DIAGNOSTIC',JSON.stringify({states,...diagnostics}));
});
