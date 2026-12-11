(function(root){'use strict';
 function check(files,destinations,rules){
  if(!Array.isArray(files)||!files.length||files.length>9||files.some(f=>!f||!['image/jpeg','image/png','video/mp4'].includes(f.mime)||!Number.isSafeInteger(f.bytes)||f.bytes<=0))return {ok:false,errors:['Choose supported JPEG, PNG or MP4 files.']};
  if(!Array.isArray(destinations)||!destinations.length)return {ok:false,errors:['Choose at least one destination before uploading.']};
  const errors=[];
  for(const destination of destinations){
   const label=String(destination.label||destination.platform||'Destination');
   const rule=Array.isArray(rules)?rules.find(r=>r.provider===destination.provider&&r.platform===destination.platform):null;
   if(!rule||rule.reason){errors.push(label+': '+(rule?.reason||'Private uploads are not supported for this destination.'));continue;}
   const videos=files.filter(f=>f.mime==='video/mp4');
   if(videos.length&&videos.length!==files.length){errors.push(label+': choose images or one video, not both.');continue;}
   if(videos.length){if(videos.length>rule.videoMaxCount||files.some(f=>f.bytes>rule.videoMaxBytes))errors.push(label+': this integration does not support these video files.');}
   else if(files.length>rule.imageMaxCount||files.some(f=>!rule.imageMimes?.includes(f.mime)||f.bytes>rule.imageMaxBytes))errors.push(label+': up to '+rule.imageMaxCount+' image(s), '+(rule.imageMimes?.includes('image/png')?'JPEG/PNG':'JPEG only')+', maximum '+Number(rule.imageMaxBytes).toLocaleString()+' bytes each.');
  }
  return {ok:errors.length===0,errors};
 }
 root.SocialFanoutMediaPreflight=Object.freeze({check});
})(globalThis);
