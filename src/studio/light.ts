import {
  DepthTexture,
  DoubleSide,
  LessEqualCompare,
  LinearFilter,
  Matrix4,
  MeshDepthMaterial,
  OrthographicCamera,
  ShaderMaterial,
  Vector3,
  WebGLRenderTarget,
  type Scene,
  type Texture,
  type WebGLRenderer,
} from 'three'

// Use a small, fixed light frustum around the performer. The floor and the
// rig overlay are on a separate layer; only the skinned mesh casts shadows.
export function keyLight() {
  const size = 1536
  const lamp = new OrthographicCamera(-1.14, 1.14, 1.14, -1.14, 1.7, 4.3)
  const depth = new DepthTexture(size, size)
  depth.compareFunction = LessEqualCompare
  depth.minFilter = depth.magFilter = LinearFilter
  const map = new WebGLRenderTarget(size, size, { depthTexture: depth })
  const pass = new MeshDepthMaterial({ side: DoubleSide, colorWrite: false })
  const center = new Vector3(0, 0.94, 0)
  const direction = new Vector3(-0.48, 0.68, 0.73).normalize()
  const transform = new Matrix4()
  return {
    uniforms: {
      occluders: { value: depth },
      direction: { value: direction },
      lightMatrix: { value: transform },
    },
    cast(renderer: WebGLRenderer, scene: Scene, lens: OrthographicCamera, mode: number) {
      if (mode === 3) return
      if (mode === 1) direction.set(0.79, 0.4, 0.36)
      else if (mode === 2) direction.set(-0.86, 0.48, 0.29)
      else direction.set(-0.48, 0.68, 0.73)
      direction.normalize()
      lamp.position.copy(direction).applyQuaternion(lens.quaternion).multiplyScalar(3).add(center)
      lamp.lookAt(center)
      lamp.updateMatrixWorld()
      transform.multiplyMatrices(lamp.projectionMatrix, lamp.matrixWorldInverse)
      scene.overrideMaterial = pass
      renderer.setRenderTarget(map)
      renderer.render(scene, lamp)
      renderer.setRenderTarget(null)
      scene.overrideMaterial = null
    },
  }
}

// Independent WebGL preview. Use the same authored atlas, finish IDs and
// expression deltas as the game, but a fixed studio key rather than a skybox.
export function lacquer(pigment: Texture, key: ReturnType<typeof keyLight>) {
  return new ShaderMaterial({
    side: DoubleSide,
    vertexColors: true,
    uniforms: { pigment: { value: pigment }, lighting: { value: 0 }, ...key.uniforms },
    vertexShader: /* glsl */ `
      #include <common>
      #include <morphtarget_pars_vertex>
      #include <skinning_pars_vertex>
      uniform mat4 lightMatrix;
      attribute vec4 _aster;
      varying vec4 finish;
      varying vec3 tone;
      varying vec3 axis;
      varying vec3 positionVS;
      varying vec3 shadow;
      varying vec2 tex;
      void main() {
        #include <skinbase_vertex>
        #include <begin_vertex>
        #include <morphtarget_vertex>
        #include <skinning_vertex>
        mat4 skin = boneMatX*skinWeight.x + boneMatY*skinWeight.y +
                    boneMatZ*skinWeight.z + boneMatW*skinWeight.w;
        skin=bindMatrixInverse*skin*bindMatrix;
        vec3 x=skin[0].xyz, y=skin[1].xyz, z=skin[2].xyz;
        axis = normalMatrix*(mat3(cross(y,z),cross(z,x),cross(x,y))*normal);
        tone = color.rgb;
        tex = uv;
        finish = _aster;
        positionVS=(modelViewMatrix*vec4(transformed,1.)).xyz;
        shadow=.5+.5*(lightMatrix*modelMatrix*vec4(transformed,1.)).xyz;
        gl_Position=projectionMatrix*vec4(positionVS,1.);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D pigment;
      uniform int lighting;
      uniform highp sampler2DShadow occluders;
      uniform vec3 direction;
      varying vec4 finish;
      varying vec3 tone;
      varying vec3 axis;
      varying vec3 positionVS;
      varying vec3 shadow;
      varying vec2 tex;
      float streak(float x, float size, float width) {
        return 1.-smoothstep(size, size+width,abs(x));
      }
      float visibility(float facing) {
        if(lighting==3) return 1.;
        // Follow the receiving triangle in depth across the filter, rather
        // than casting a row of little shadows on a sloping shoulder.
        vec3 plane=cross(dFdx(shadow),dFdy(shadow));
        vec2 dz=abs(plane.z)>1e-14 ? -plane.xy/plane.z : vec2(0.);
        float bias = mix(.00185,.00039,smoothstep(.0,.88,abs(facing)));
        vec3 p=shadow-vec3(0,0,bias);
        float sum=texture(occluders,p);
        vec2 spread=vec2(.414,.237);
        for(int i=0;i<12;i++) {
          spread=mat2(-.737,.676,-.676,-.737)*spread;
          vec2 offset=spread*(.0011+.00021*float(i));
          sum+=texture(occluders,p+vec3(offset,clamp(dot(offset,dz),-.003,.003)));
        }
        return sum/13.;
      }
      void main() {
        int id = int(finish.x+.5);
        bool face = id==2 || id==3 || id==4 || id==12;
        bool metal = id==8 || id==9;
        vec3 n = normalize(axis);
        if(!gl_FrontFacing) n=-n;
        vec3 c = texture2D(pigment,tex).rgb*tone;
        vec3 light=direction;
        vec3 key = lighting==1 ? vec3(1.44,.876,.612) :
                   lighting==2 ? vec3(.85,.923,1.35) : vec3(1.043,1.,.985);
        vec3 bounce = lighting==1 ? vec3(.67,.32,.40) :
                      lighting==2 ? vec3(.32,.376,.685) : vec3(.663,.52,.677);
        vec3 edge = lighting==1 ? vec3(1.,.53,.18) :
                    lighting==2 ? vec3(.38,.63,1.13) : vec3(.65,.63,1.);
        float l = dot(light,n);
        float z = abs(n.z);
        float mid = smoothstep(-.235,-.11,l);
        float hot = smoothstep(-.14,.95,l);
        float lit = mix(.42,visibility(l),smoothstep(-.12,.2,l));
        float spill = .62+.38*lit;
        vec3 shade=mix(bounce,key,.76*mid+.24*hot);
        if(id==1) {
          float wrap=smoothstep(-.29,-.051,l);
          float ambient=clamp((.95-tone.g)*3.19,0.,1.);
          shade=mix(bounce*vec3(1.09,.88,.81),key,.41*wrap+.59*hot);
          shade*=mix(vec3(1.),vec3(.861,.746,.793),ambient);
          shade*=mix(vec3(.863,.702,.752),vec3(1.),lit);
          if (lighting==2) shade+=vec3(.107,.022,.013)*smoothstep(.04,.72,-n.x);
          shade*=.942+.085*smoothstep(-.51,.67,n.y);
        } else if(!face) shade*=spill;
        if(face) {
          shade = mix(mix(bounce,key,smoothstep(-.44,.55,l)),vec3(1.),id==2?.48:.86);
          if(id==2) shade*=mix(vec3(.955,.803,.854),vec3(1.),lit);
          if(id==4) shade*=.72;
        }
        vec3 v=vec3(0,0,1);
        vec3 r=reflect(-v,n);
        float offset = r.x + .19*r.y;
        float pixel=clamp(.47*fwidth(offset),.013,.12);
        vec3 tangent=dFdy(positionVS)*dFdx(tex.x)-dFdx(positionVS)*dFdy(tex.x);
        tangent-=n*dot(n,tangent);
        vec3 strand=tangent*inversesqrt(max(dot(tangent,tangent),1e-24));
        float band=abs(dot(strand,normalize(v+light*.56+vec3(0,.24,0))));
        float softness=min(.16,.52*fwidth(band));
        vec3 spec=vec3(0);
        if(id==5) {
          float sheen=streak(band,.008,.121+softness);
          float twin=streak(band-.211,.006,.063+softness);
          float feather=(sheen+.153*twin)*(.087/(.087+softness));
          spec=vec3(.031,.025,.068)*feather*hot*(.28+.72*z)*spill;
          spec+=vec3(.012,.009,.024)*streak(r.y-.32,.009,.104+pixel)*hot*spill;
        } else if(metal||id==7||id==10) {
          float box=streak(offset+.57,.016,pixel)+.61*streak(offset-.74,.009,pixel);
          float reflection=box*(.19+.81*smoothstep(-.4,.33,r.y));
          reflection += .92*pow(max(.0,dot(r,normalize(light))),154.);
          spec = (metal?vec3(1.16,.97,.58):vec3(.96,.845,1.))
              * (metal?.94:id==7?.101:.018)*reflection*spill;
          if(metal) {
            float sky=smoothstep(-.48,.68,r.y);
            shade*=.53+.58*sky;
            spec+=vec3(.26,.19,.08)*streak(r.y+.16,.046,.072+pixel)*spill;
          } else {
            float sky=smoothstep(.05,.92,r.y);
            float gloss=streak(r.x+.55,.042,pixel+.15)*smoothstep(-.7,.21,r.y);
            spec+=vec3(.827,.704,1.)*(sky*.77+gloss)*(id==7?.035:.012)*spill;
          }
        } else if (id==6) {
          spec=.064*vec3(.98,.27,.18)*smoothstep(.59,.99,1.-abs(l))*spill;
        }
        float rim=(1.-smoothstep(.12,.52,z))*smoothstep(-.81,.14,-l);
        float ink=1.-smoothstep(.018,.217,z);
        float weight=finish.w>1. ? .73 : finish.w*(id==1 ? .63 : 1.);
        vec3 lin=c*shade+spec+edge*rim*(face?.012:lighting==0?.073:.17);
        if (id==5 || id==7) lin+=edge*(lighting==2?.283:.108)*streak(z-.28,.013,.19)*smoothstep(.03,.58,n.x);
        lin*=mix(vec3(1.),vec3(.24,.058,.17),ink*weight);
        if(lighting==3) lin=mix(vec3(.072,.073,.122),vec3(.92,.679,.473),.34+.66*hot);
        gl_FragColor=vec4(lin,1.);
        #include <colorspace_fragment>
      }
    `,
  })
}

export function ground() {
  return new ShaderMaterial({
    uniforms: { left: { value: null }, right: { value: null }, center: { value: null } },
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 point;
      void main(){
        vec4 world=modelMatrix*vec4(position,1.);
        point=world.xz;
        gl_Position=projectionMatrix*viewMatrix*world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 left, right, center;
      varying vec2 point;
      float footprint(vec3 shoe) {
        vec2 delta=point-shoe.xz;
        float weight=1.-smoothstep(.03,.28,shoe.y);
        return weight*(.24*exp(-dot(delta,delta)*72.)+.39*exp(-dot(delta,delta)*490.));
      }
      void main(){
        float d=length(point);
        float rim=1.-smoothstep(.002,.002+max(fwidth(d),.0002),abs(d-.707));
        float shadow=.166*exp(-length(point-center.xz)*3.62)+footprint(left)+footprint(right);
        vec3 shade=mix(vec3(.022,.009,.037),vec3(.74,.35,.16),rim);
        gl_FragColor=vec4(shade,min(.81,shadow+.53*rim));
        #include <colorspace_fragment>
      }
    `,
  })
}
