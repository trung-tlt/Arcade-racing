import * as THREE from 'three';

/** The gradient dome: zenith -> mid -> horizon with a sun disc and glow (three's Sky.js washes out at this sun height). */
export function skyMaterial(
  sky: { zenith: string; mid: string; horizon: string },
  sunDir: THREE.Vector3,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      sunDir: { value: sunDir },
      zen: { value: new THREE.Color(sky.zenith) },
      mid: { value: new THREE.Color(sky.mid) },
      hor: { value: new THREE.Color(sky.horizon) },
    },
    vertexShader:
      'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 sunDir; uniform vec3 zen; uniform vec3 mid; uniform vec3 hor; varying vec3 vDir;
      void main(){
        float h = clamp(vDir.y, -0.2, 1.0);
        vec3 c = mix(hor, mid, smoothstep(0.0, 0.25, h));
        c = mix(c, zen, smoothstep(0.25, 0.9, h));
        if (h < 0.0) c = hor * 0.92;
        float sd = max(dot(normalize(vDir), normalize(sunDir)), 0.0);
        c += vec3(1.0, 0.92, 0.75) * (pow(sd, 400.0) * 6.0 + pow(sd, 12.0) * 0.25);
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
}
