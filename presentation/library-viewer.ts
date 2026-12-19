// On-demand, self-contained Sculta preview. No texture, URL, script or third-party asset loader.
type Part={positions:Float32Array;indices:Uint16Array|Uint32Array};

/** Reject malformed data before allocating GPU buffers. */
function check(ok:unknown):asserts ok { if(!ok) throw Error('unsupported_mesh'); }

/** Read only the flat, indexed triangles emitted by the host's validated Sculta exporter. */
export function parseMesh(data:ArrayBuffer) {
  const size=data.byteLength, header=new DataView(data);
  check(size>=32&&size<=32*1024*1024&&size%4===0&&header.getUint32(0,true)===0x46546c67&&
    header.getUint32(4,true)===2&&header.getUint32(8,true)===size&&header.getUint32(16,true)===0x4e4f534a);
  const n=header.getUint32(12,true), start=28+n;
  check(n<=1024*1024&&start<size&&start%4===0&&header.getUint32(start-4,true)===0x004e4942&&
    header.getUint32(start-8,true)===size-start);
  const json=new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(data,20,n));
  const doc=JSON.parse(json,(key,value)=>{
    check(!/^(uri|images|textures|extensions\w*|sparse|children|skins|animations|targets|byteStride|__proto__)$/i.test(key));
    return value;
  });
  const {nodes,meshes,accessors,bufferViews,buffers}=doc, bytes=buffers?.[0]?.byteLength;
  check(doc.asset?.version==='2.0'&&buffers?.length===1&&Number.isInteger(bytes)&&bytes<=size-start&&bytes>size-start-4);
  for(const list of [nodes,meshes,accessors,bufferViews]) check(Array.isArray(list)&&list.length&&list.length<=1024);
  check(nodes.length<=128&&meshes.length<=128&&doc.scene===0&&doc.scenes?.length===1&&doc.scenes[0].nodes.length===nodes.length);
  const parts:Part[]=[], min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
  let vertices=0, elements=0;
  /** Enforce dense, aligned and bounded views, including reused mesh budgets. */
  function read(id:number,position:boolean) {
    const a=accessors[id], view=bufferViews[a?.bufferView];
    check(Number.isInteger(id)&&a&&Number.isInteger(a.bufferView)&&(a.byteOffset??0)===0&&Number.isInteger(a.count)&&a.count>0);
    check(position ? a.type==='VEC3'&&a.componentType===5126 : a.type==='SCALAR'&&[5123,5125].includes(a.componentType));
    const offset=view?.byteOffset??0, width=position?12:a.componentType===5123?2:4;
    check(view?.buffer===0&&Number.isInteger(offset)&&offset>=0&&offset%(width===2?2:4)===0&&
      view.byteLength===a.count*width&&offset+view.byteLength<=bytes);
    return {offset:start+offset,count:Number(a.count),width};
  }
  for(const [index,node] of nodes.entries()) {
    check(doc.scenes[0].nodes[index]===index&&Number.isInteger(node.mesh)&&!node.matrix&&!node.translation&&!node.rotation&&!node.scale);
    const primitives=meshes[node.mesh]?.primitives;
    check(primitives?.length===1&&primitives[0].mode===4);
    const v=read(primitives[0].attributes?.POSITION,true), i=read(primitives[0].indices,false);
    vertices+=v.count; elements+=i.count;
    check(v.count>=3&&vertices<=500000&&i.count%3===0&&elements<=3000000);
    const positions=new Float32Array(data,v.offset,v.count*3);
    const indices=i.width===2?new Uint16Array(data,i.offset,i.count):new Uint32Array(data,i.offset,i.count);
    for(let j=0;j<positions.length;j++){
      const x=positions[j], axis=j%3;
      check(Number.isFinite(x));
      min[axis]=Math.min(x,min[axis]); max[axis]=Math.max(x,max[axis]);
    }
    for(const value of indices) check(value<v.count);
    parts.push({positions,indices});
  }
  const center=min.map((x,i)=>(x+max[i])/2);
  const radius=Math.hypot(...center.map((x,i)=>x-min[i]));
  check(radius>0&&Number.isFinite(radius));
  return {parts,center,radius};
}

const vertex=`#version 300 es
layout(location=0) in vec3 position;
uniform vec3 center, pose;
uniform float scale, aspect;
out vec3 point;
void main(){
  vec3 v=(position-center)*scale;
  vec2 c=cos(pose.xy), s=sin(pose.xy);
  v.xz=mat2(c.x,s.x,-s.x,c.x)*v.xz;
  v.yz=mat2(c.y,s.y,-s.y,c.y)*v.yz;
  point=v;
  gl_Position=vec4(v.x*pose.z*min(1.,1./aspect),v.y*pose.z*min(1.,aspect),-v.z*.9,1.);
}`;
// Face normals from screen-space derivatives work for meshes without exported normals.
const fragment=`#version 300 es
precision highp float;
in vec3 point;
out vec4 color;
void main(){
  vec3 normal=normalize(cross(dFdx(point),dFdy(point)));
  float diffuse=max(0.,dot(normal,normalize(vec3(-.45,.72,.62))));
  color=vec4(vec3(.12,.27,.55)+vec3(.49,.55,.41)*diffuse,1.);
}`;

/** Draw only on interaction or resize. Release every resource when the preview goes away. */
export function viewer(canvas:HTMLCanvasElement,data:ArrayBuffer,onLost:()=>void) {
  const mesh=parseMesh(data);
  const gl=canvas.getContext('webgl2',{antialias:true,alpha:true});
  check(gl);
  const events=new AbortController(), opts={signal:events.signal};
  const program=gl.createProgram();
  const buffers:WebGLBuffer[]=[];
  let resize:ResizeObserver|undefined;
  /** Explicit cleanup also covers shader failure and interrupted setup. */
  function destroy() {
    events.abort(); resize?.disconnect();
    for(const buffer of buffers) gl!.deleteBuffer(buffer);
    gl!.deleteProgram(program);
    gl!.getExtension('WEBGL_lose_context')?.loseContext();
  }
  try {
    check(program);
    for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]] as const) {
      const shader=gl.createShader(type);
      check(shader);
      gl.shaderSource(shader,source); gl.compileShader(shader);
      gl.attachShader(program,shader); gl.deleteShader(shader);
      check(gl.getShaderParameter(shader,gl.COMPILE_STATUS));
    }
    gl.linkProgram(program); check(gl.getProgramParameter(program,gl.LINK_STATUS));
    gl.useProgram(program); gl.enable(gl.DEPTH_TEST); gl.enableVertexAttribArray(0);
    gl.uniform3f(gl.getUniformLocation(program,'center'),mesh.center[0],mesh.center[1],mesh.center[2]);
    gl.uniform1f(gl.getUniformLocation(program,'scale'),1/mesh.radius);
    const pose=gl.getUniformLocation(program,'pose'),aspect=gl.getUniformLocation(program,'aspect');
    /** Upload one immutable stream and keep its handle for disposal. */
    function upload(target:number,values:Float32Array|Uint16Array|Uint32Array) {
      const buffer=gl!.createBuffer();
      check(buffer); buffers.push(buffer);
      gl!.bindBuffer(target,buffer); gl!.bufferData(target,values,gl!.STATIC_DRAW);
      return buffer;
    }
    const parts=mesh.parts.map(part=>({
      positions:upload(gl.ARRAY_BUFFER,part.positions),indices:upload(gl.ELEMENT_ARRAY_BUFFER,part.indices),
      count:part.indices.length,type:part.indices.BYTES_PER_ELEMENT===2?gl.UNSIGNED_SHORT:gl.UNSIGNED_INT
    }));
    let yaw=0,pitch=0,zoom=1;
    /** Scale to the smaller dimension so the object fits in a tall or wide panel. */
    function draw() {
      const ratio=Math.min(2,globalThis.devicePixelRatio||1);
      const width=Math.max(1,Math.round(canvas.clientWidth*ratio)),height=Math.max(1,Math.round(canvas.clientHeight*ratio));
      if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}
      gl!.viewport(0,0,width,height); gl!.clear(gl!.COLOR_BUFFER_BIT|gl!.DEPTH_BUFFER_BIT);
      gl!.uniform1f(aspect,width/height); gl!.uniform3f(pose,yaw,pitch,zoom);
      for(const part of parts) {
        gl!.bindBuffer(gl!.ARRAY_BUFFER,part.positions); gl!.vertexAttribPointer(0,3,gl!.FLOAT,false,0,0);
        gl!.bindBuffer(gl!.ELEMENT_ARRAY_BUFFER,part.indices); gl!.drawElements(gl!.TRIANGLES,part.count,part.type,0);
      }
    }
    /** Share bounded zoom and orbit between keyboard-accessible controls and gestures. */
    function move(dx:number,dy:number,factor=1) {
      yaw+=dx; pitch+=dy; zoom=Math.min(8,Math.max(.2,zoom*factor)); draw();
    }
    /** Return to an oblique view showing the top and side faces. */
    function reset() {yaw=-.52; pitch=.58; zoom=.94; draw();}
    let drag:PointerEvent|undefined;
    canvas.addEventListener('pointerdown',e=>{
      if(e.button===0&&!drag){canvas.setPointerCapture(e.pointerId);drag=e;}
    },opts);
    canvas.addEventListener('pointermove',e=>{
      if(drag&&e.pointerId===drag.pointerId){move((e.clientX-drag.clientX)*.012,(e.clientY-drag.clientY)*.012);drag=e;}
    },opts);
    canvas.addEventListener('lostpointercapture',()=>{drag=undefined;},opts);
    canvas.addEventListener('wheel',e=>{e.preventDefault();move(0,0,e.deltaY>0?.88:1/.88);},{...opts,passive:false});
    canvas.addEventListener('webglcontextlost',onLost,opts);
    if(typeof ResizeObserver!=='undefined'){resize=new ResizeObserver(draw);resize.observe(canvas);}
    reset();
    return {reset,move,destroy};
  } catch(error) {destroy(); throw error;}
}
