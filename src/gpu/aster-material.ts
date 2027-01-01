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
  let side = select(smoothstep(.362,.466,light),smoothstep(.329,.492,light),skin);
  let value = .53 + .27*side + .2*light;
  var tint = mix(vec3f(.85,.74,.93),vec3f(1),side);
  var coat = vec3f(0);
  let r = reflect(-v,n);
  let night = saturate(g.climate.y);
  let wet = saturate(g.climate.z);
  let dusk = saturate(g.climate.w);
  let day = smoothstep(.47,4.05,g.sun.w);
  let sky = .44 + .56*day;
  let moonlight = mix(vec3f(1),vec3f(.34,.46,.75),night);
  let vault = bwDiffuseVault(1.);
  let skyHue = clamp(vault / max(.0001,dot(vault,vec3f(.2126,.7152,.0722))),
                     vec3f(.63),vec3f(1.48));
  let bounce = moonlight*mix(vec3f(1),vec3f(.87,.74,.71),dusk)
                    *mix(vec3f(1),vec3f(.65,.75,.9),wet)
                    *mix(vec3f(1),skyHue,.35*(1.-night));
  let back = smoothstep(-.52,.42,-dot(v,g.sun.xyz));
  let contour = mix(vec3f(.62,.52,1.),vec3f(1.,.55,.29),dusk);
  let right = normalize(vec3f(v.z,0,-v.x) + vec3f(0.0001));
  let lamp = mix(vec3f(.46,.52,1),vec3f(1,.54,.27),smoothstep(-.33,.08,dot(n,right)));
  let slope = dot(r,right) + .21*r.y;
  // Hair follows the curve of the actual UV ribbons, even off-axis or
  // moving against the wind. Use gradients before any divergent branches.
  let along = dpdy(s.p)*dpdx(s.uv.x) - dpdx(s.p)*dpdy(s.uv.x);
  let comb = along - n*dot(n,along);
  let fibre = comb*inverseSqrt(max(dot(comb,comb),1e-16));
  let halfRay = normalize(v + .67*g.sun.xyz + vec3f(0,.31,0));
  let brushed = abs(dot(fibre,halfRay));
  let pixel = min(.18, .55*fwidth(brushed));
  let stripePixel = clamp(.42*fwidth(slope),.008,.092);
  if (hair) {
    let key = 1.-smoothstep(.012,.117+pixel,brushed);
    let fringe = 1.-smoothstep(.0,.066+pixel,abs(brushed-.211));
    let glowLine = (key*.036+fringe*.007) * (.093 / (.093+pixel));
    coat = mix(vec3f(.61,.56,1),vec3f(1,.65,.54),dusk*.67)
           *glowLine*facing*sky*(.27+.73*side)*(1.+.32*wet);
  } else if (leather || jewel) {
    let softbox = 1.-smoothstep(.012,.042+stripePixel,abs(slope+.55));
    let flag = 1.-smoothstep(.009,.032+stripePixel,abs(slope-.77));
    let fall = smoothstep(-.37,.45,r.y);
    let stripe = (softbox*.77+flag*.6)*(.22+.78*fall);
    let gloss = select(select(.062,.012,kind==10u),1.07,jewel);
    let reflected = mix(vec3f(.86,.83,1),vec3f(1,.8,.4),select(.0,.91,jewel));
    coat = reflected*gloss*stripe*sky*(1.+.35*wet);
    if (jewel) {
      coat += vec3f(1.,.91,.64)*smoothstep(.958,.992,dot(r,halfRay))*.69;
    }
  } else if (silk) {
    coat = vec3f(1,.26,.18)*pow(1.-abs(dot(n,halfRay)),4.)*.028*sky;
  } else if (skin) {
    let cavity = saturate((.95-s.color.g)*3.2);
    tint = mix(vec3f(.9,.624,.683),vec3f(1,.99,.99),side)
          *mix(vec3f(1),vec3f(.846,.752,.782),cavity);
  }
  let trim = select(select(.059,.117,hair),.015,skin||portrait);
  let dark = max(night,.84*wet);
  let hotRim = (1.-smoothstep(.18,.55,facing)) * dark;
  // A narrow key just inside the ink keeps the dark silhouette against
  // roofs legible in the chase lens. Do not lift the whole model in fog.
  let chase = (1.-actor.state.w) * smoothstep(53.,82.,length(g.eye.xyz-s.p));
  let lineKey = smoothstep(.08,.21,facing)*(1.-smoothstep(.29,.5,facing));
  let darkDye = hair || kind==10u || kind==7u;
  let pool = lineKey*(.46+.54*light)*select(.19,1.,darkDye)*sky;
  let keyColour = mix(mix(vec3f(.55,.63,1.),vec3f(1.,.84,.64),side),vec3f(1.,.415,.147),dusk);
  let edge = contour*rim*trim*(.35+.65*sky + back*(.78*dusk+.57*night))
           + lamp*hotRim*select(select(.106,.21,jewel),.032,portrait)
           + keyColour*pool*(.245*chase+.576*back*dusk)
           + mix(vec3f(.58,.73,1.), vec3f(1,.453,.126),dusk)
             *lineKey*select(.18,1.,darkDye)*(.154*night+.26*back*dusk);
  let energy = select(select(.49,1.34,jewel),.055,portrait||skin);
  let channel = glow * energy;
  var fill = c*tint*select(.33,mix(.395,.277+.122*light,day),skin);
  var lit = c*tint*value*select(1.,mix(.91,.65,day),skin);
  var roughness = s.finish.y * (1.-.21*wet*select(0.,1.,hair||silk||leather));
  if (portrait) {
    // Preserve the inked eyes and mouth in hard sun. Facial value design
    // comes mainly from the hand-painted shadows, not a hot specular lobe.
    let iris = kind == 3u;
    let flat = select(mix(.60,.542,day),.87,iris);
    let cheek = mix(vec3f(.86,.68,.74),vec3f(1,.97,.95),smoothstep(.24,.56,light));
    fill = c*flat*select(cheek,vec3f(1),iris||ink);
    lit = c*select(.18,.085,iris||ink);
    roughness = .97;
  }
  if (jewel) {
    fill += c * vec3f(.24,.126,.052) * dark;
  } else if (skin || kind==2u) {
    // Keep skin warm at night without lighting the whole torso like a
    // second sun. The grazing edge comes from the street / sky pair.
    fill = fill*(1.-.15*dark) + c*vec3f(.054,.024,.011)*dark;
  }
  fill *= mix(bounce,vec3f(1),select(.0,.44,kind==3u));
  var result = pbr(s.p, n, lit, roughness, s.finish.z*.86, fill+edge+coat+channel);
  let stroke = 1.-smoothstep(.015,.23,facing);
  let weight = select(clamp(s.finish.w,0.,.85),.79,s.finish.w>1.) * select(1.,.7,skin);
  let line = vec3f(.26,.115,.23);
  let outline = mix(vec3f(1),line,stroke*weight);
  // Compress only the hottest sunlit skin highlights, not the entire pass.
  // Retain detail in broad cheek planes and on the rim of the shoulders.
  if (skin || kind == 2u) {
    let hot = max(0., result.light.r-.84);
    result.light = vec4f(result.light.rgb/(1.+.43*hot),result.light.a);
  }
  let inkValue = select(1.,.43,ink);
  result.light = vec4f(result.light.rgb*outline*inkValue,result.light.a);
  return result;
`
