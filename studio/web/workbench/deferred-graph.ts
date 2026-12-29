import { deferredComponent } from '../deferred-component'

export const ArtifactGraphCanvas = deferredComponent(() => import('./graph-canvas'), '图谱画布')
