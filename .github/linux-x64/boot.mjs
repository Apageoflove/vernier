import {kernelFor} from '../src/chat/native-kernel.ts';
import {engineRequest} from '../src/chat/native-engine.ts';

const health = await engineRequest({op:'health'});
if (health.protocol !== 1 || kernelFor('shell')?.KERNEL_ABI !== 2 ||
    !kernelFor('index') || kernelFor('cost')) throw Error('Incorrect Rust profile');
console.error('VERNIER rust-fast ABI 2 engine 1 workers '+health.workers);
