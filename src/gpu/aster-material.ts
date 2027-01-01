// Finish IDs and reflectance are authored with the rig in tools/aster/palette.py.
// Work inside the game's deferred lighting path so fog, street lights and the
// reflection pass still see the same character.
export const asterMaterial = /* wgsl */ `
  let kind = u32(round(s.finish.x));
  let skin = kind == 1u;
  let portrait = (kind >= 2u && kind <= 4u) || kind == 12u;
  let ink = kind == 4u;
  let hair = kind == 5u;
  let silk = kind == 6u;
  let leather = kind == 7u || kind == 10u;
  let jewel = kind == 8u || kind == 9u;
  let v = normalize(g.eye.xyz-s.p);
  let facing = saturate(abs(dot(n,v)));
  let light = saturate(dot(n,g.sun.xyz)*.5+.5);
  let side = smoothstep(.37,.445,light);
  let value = .53 + .27*side + .2*light;
  var tint = mix(vec3f(.85,.74,.93),vec3f(1),side);
  var coat = vec3f(0);
  let r = reflect(-v,n);
  let sky = .34 + .66*saturate(g.sun.w);
  let right = normalize(vec3f(v.z,0,-v.x) + vec3f(0.0001));
  let slope = dot(r,right) + .21*r.y;
  // Hair follows the curve of the actual UV ribbons, even off-axis or
  // moving against the wind. Use gradients before any divergent branches.
  let along = dpdy(s.p)*dpdx(s.uv.x) - dpdx(s.p)*dpdy(s.uv.x);
  let fibre = along*inverseSqrt(max(dot(along,along),1e-16));
  let halfRay = normalize(v + .67*g.sun.xyz + vec3f(0,.31,0));
  let brushed = abs(dot(fibre,halfRay));
  let pixel = min(.18, .55*fwidth(brushed));
  if (hair) {
    let key = 1.-smoothstep(.025,.142+pixel,brushed);
    let fringe = 1.-smoothstep(.0,.073+pixel,abs(brushed-.22));
    let glowLine = key*.064+fringe*.019;
    coat = vec3f(.62,.53,1)*glowLine*facing*sky*(.34+.66*side);
  } else if (leather || jewel) {
    let softbox = 1.-smoothstep(.03,.12,abs(slope+.55));
    let flag = 1.-smoothstep(.018,.096,abs(slope-.77));
    let fall = smoothstep(-.37,.45,r.y);
    let stripe = (softbox*.77+flag*.6)*(.22+.78*fall);
    let gloss = select(select(.14,.044,kind==10u),.71,jewel);
    coat = mix(vec3f(.86,.83,1),vec3f(1,.75,.32),select(.0,.89,jewel))*gloss*stripe*sky;
  } else if (silk) {
    coat = vec3f(1,.26,.18)*pow(1.-abs(dot(n,halfRay)),4.)*.05*sky;
  } else if (skin) {
    tint = mix(vec3f(1,.68,.68),vec3f(1),side);
  }
  let trim = select(select(.075,.136,hair),.024,skin||portrait);
  let edge = vec3f(.62,.52,1.)*rim*trim*(.3+.7*sky);
  let energy = select(select(.49,1.34,jewel),.055,portrait||skin);
  let channel = glow * energy;
  var fill = c*tint*select(.38,.48,skin);
  var lit = c*tint*value;
  var roughness = s.finish.y;
  if (portrait) {
    // Preserve the inked eyes and mouth in hard sun. Facial value design
    // comes mainly from the hand-painted shadows, not a hot specular lobe.
    let iris = kind == 3u;
    let flat = select(.72,.89,iris);
    fill = c*flat*vec3f(1,.94,.96);
    lit = c*select(.24,.10,iris||ink);
    roughness = .97;
  }
  var result = pbr(s.p, n, lit, roughness, s.finish.z*.8, fill+edge+coat+channel);
  let stroke = 1.-smoothstep(.015,.23,facing);
  let weight = select(clamp(s.finish.w,0.,.85),.79,s.finish.w>1.);
  let line = vec3f(.26,.115,.23);
  let outline = mix(vec3f(1),line,stroke*weight);
  let inkValue = select(1.,.43,ink);
  result.light = vec4f(result.light.rgb*outline*inkValue,result.light.a);
  return result;
`
