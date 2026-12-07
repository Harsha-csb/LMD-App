import 'dart:async';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';
import '../app/config.dart';
import '../data/api.dart';
import '../data/discovery_card.dart';
import '../state/app_state.dart';
import '../services/format.dart';
import '../widgets/ui.dart';

class SocialPlan extends StatefulWidget {
 const SocialPlan({super.key,required this.card,required this.group});
 final String card,group;
 @override State<SocialPlan> createState()=>_SocialPlanState();
}
class _SocialPlanState extends State<SocialPlan>{
 final title=TextEditingController(),location=TextEditingController(),budget=TextEditingController(),notes=TextEditingController();
 Map? point; List<Map> places=[],stays=[]; final prefs=<String>{}; int people=2,rooms=1,seq=0; bool busy=false,future=false,searched=false; String? error; late DateTime start=DateTime.now(),end=start.add(const Duration(days:1));
 String get category=>'${discoveryGroups.expand((g)=>(g['cards'] as List).whereType<Map>()).firstWhere((c)=>c['id']==widget.card,orElse:()=>{'title':'Create Your Crew'})['title']}';
 @override void dispose(){title.dispose();location.dispose();budget.dispose();notes.dispose();super.dispose();}
 Future<void> lookup(String q)async{final n=++seq;setState((){point=null;places=[];searched=false;stays=[];});if(q.trim().length<2)return;await Future.delayed(const Duration(milliseconds:300));if(!mounted||n!=seq)return;try{final r=await api.places(q);if(mounted&&n==seq)setState(()=>places=r is List?r.whereType<Map>().where((p)=>p['lat']!=null&&p['lng']!=null&&p['hotelId']==null&&p['kind']!='hotel').toList():[]);}catch(e){if(mounted&&n==seq)setState(()=>error='$e');}}
 Map<String,dynamic> get body=>{'title':title.text.trim().isEmpty?category:title.text.trim(),'category':category,'origin':location.text,'destination':location.text,'point':point==null?null:{'lat':num.tryParse('${point!['lat']}'),'lng':num.tryParse('${point!['lng']}')},'people':people,'rooms':rooms,'budget':(num.tryParse(budget.text)??0)*people,'radius':50,'date':iso(start),'checkout':iso(end),'preferences':prefs.toList(),'notes':notes.text,'surprise':widget.card=='surprise-parents'};
 Future<void> find()async{if(point==null||(num.tryParse(budget.text)??0)<=0){setState(()=>error='Select a location and enter your budget.');return;}setState((){busy=true;error=null;searched=false;stays=[];});try{final r=await api.send('POST','/app/social/recommend',body) as Map;if(mounted)setState((){future=r['future']==true;stays=(r['items'] as List).whereType<Map>().toList();searched=true;});}catch(e){if(mounted)setState(()=>error='$e');}finally{if(mounted)setState(()=>busy=false);}}
 Future<void> create(Map? h)async{if(context.read<AppState>().token==null){await context.push('/signin');if(!mounted||context.read<AppState>().token==null)return;}setState(()=>busy=true);try{final r=await api.send('POST','/app/social/trips',{...body,if(h!=null)'hotelId':h['hotelId']}) as Map;if(mounted)context.push('/social/${r['id']}');}catch(e){if(mounted)setState(()=>error='$e');}finally{if(mounted)setState(()=>busy=false);}}

@override
Widget build(BuildContext context) {
  return Scaffold(
    appBar: AppBar(
      title: Text(category),
    ),
    body: ListView(
      padding: const EdgeInsets.fromLTRB(20, 12, 20, 110),
      children: [
        Text(
          widget.group == 'travel-together'
              ? "Enough postponed plans. Let's meet!"
              : widget.group == 'make-a-memory'
                  ? "Make a moment they'll remember."
                  : 'Your routine can wait.',
          style: Theme.of(context).textTheme.headlineSmall,
        ),

        TextField(
          controller: title,
          decoration: const InputDecoration(
            labelText: 'Name your adventure',
          ),
        ),

        TextField(
          controller: location,
          onChanged: lookup,
          decoration: const InputDecoration(
            labelText: 'Search destination or area',
          ),
        ),

        for (final p in places)
          ListTile(
            title: Text('${p['name']}'),
            onTap: () {
              ++seq;
              setState(() {
                point = p;
                location.text = '${p['name']}';
                places = [];
              });
            },
          ),

        ListTile(
          title: Text('${iso(start)} – ${iso(end)}'),
          trailing: const Icon(Icons.calendar_month),
          onTap: () async {
            final d = await showDateRangePicker(
              context: context,
              firstDate: DateTime.now().subtract(
                const Duration(days: 1),
              ),
              lastDate: DateTime.now().add(
                const Duration(days: 365),
              ),
            );

            if (d != null && mounted) {
              setState(() {
                start = d.start;
                end = d.end;
                searched = false;
              });
            }
          },
        ),

        Row(
          children: [
            const Expanded(child: Text('Travellers')),
            IconButton(
              onPressed: people > 1
                  ? () => setState(() {
                        people--;
                        if (rooms > people) rooms = people;
                        searched = false;
                      })
                  : null,
              icon: const Icon(Icons.remove),
            ),
            Text('$people'),
            IconButton(
              onPressed: people < 50
                  ? () => setState(() {
                        people++;
                        searched = false;
                      })
                  : null,
              icon: const Icon(Icons.add),
            ),
          ],
        ),

        Row(
          children: [
            const Expanded(child: Text('Rooms')),
            IconButton(
              onPressed: rooms > 1
                  ? () => setState(() {
                        rooms--;
                        searched = false;
                      })
                  : null,
              icon: const Icon(Icons.remove),
            ),
            Text('$rooms'),
            IconButton(
              onPressed: rooms < people && rooms < 20
                  ? () => setState(() {
                        rooms++;
                        searched = false;
                      })
                  : null,
              icon: const Icon(Icons.add),
            ),
          ],
        ),

        Wrap(
          spacing: 8,
          children: [
            for (final p in {
              'pool': 'Pool',
              'parking': 'Parking',
              'wifi': 'Wi-Fi',
              'bf': 'Breakfast',
            }.entries)
              FilterChip(
                label: Text(p.value),
                selected: prefs.contains(p.key),
                onSelected: (v) {
                  setState(() {
                    v ? prefs.add(p.key) : prefs.remove(p.key);
                    searched = false;
                  });
                },
              ),
          ],
        ),

        TextField(
          controller: budget,
          keyboardType: TextInputType.number,
          onChanged: (_) => setState(() => searched = false),
          decoration: const InputDecoration(
            labelText: 'Total stay budget per person (INR)',
          ),
        ),

        TextField(
          controller: notes,
          maxLines: 3,
          decoration: const InputDecoration(
            labelText: 'What would make this special?',
          ),
        ),

        const SizedBox(height: 16),

        FilledButton(
          onPressed: busy ? null : find,
          child: const Text('Find our perfect stay'),
        ),

        if (busy)
          const LinearProgressIndicator(),

        if (error != null)
          Text(error!),

        if (searched && future) ...[
          const Text(
            'Future planning only. Live rates are available on eligible dates.',
          ),
          FilledButton(
            onPressed: busy ? null : () => create(null),
            child: const Text('Create planning trip'),
          ),
        ],

        if (searched && !future && stays.isEmpty)
          const Text('No matching live stays returned.'),

        if (searched)
          for (final h in stays)
            Card(
              child: Column(
                children: [
                  Photo(
                    h['photo']?.toString(),
                    height: 150,
                  ),
                  ListTile(
                    title: Text('${h['name']}'),
                    subtitle: Text(
                      'Estimated ₹${h['estimatedStay']}',
                    ),
                  ),
                  FilledButton(
                    onPressed: busy ? null : () => create(h),
                    child: const Text('Shortlist & create trip'),
                  ),
                ],
              ),
            ),
      ],
    ),
  );
}

}
class SocialRoom extends StatefulWidget{const SocialRoom({super.key,required this.id});final String id;@override State<SocialRoom> createState()=>_SocialRoomState();}
class _SocialRoomState extends State<SocialRoom>{Map? trip;String? error;bool busy=false,loading=false;int tab=0;Timer? timer;final text=TextEditingController();String get path=>'/app/social/trips/${widget.id}';
 @override void initState(){super.initState();load();timer=Timer.periodic(const Duration(seconds:4),(_)=>load());}
 @override void dispose(){timer?.cancel();text.dispose();super.dispose();}
 Future<void> load()async{if(loading||busy)return;loading=true;try{final r=await api.get(path) as Map;if(mounted)setState((){trip=r;error=null;});}catch(e){if(mounted)setState(()=>error='$e');}finally{loading=false;}}
 Future<void> act(String a,[Map<String,dynamic> b=const {}])async{if(busy)return;setState(()=>busy=true);try{final r=await api.send('POST','$path/$a',b) as Map;if(!mounted)return;if(a=='invite'){final link='${Config.siteUrl}/trip/${widget.id}?invite=${r['invite']}';await launchUrl(Uri.https('wa.me','/',{'text':'Join our trip! $link'}),mode:LaunchMode.externalApplication);}else{setState(()=>trip=r);if(a=='message')text.clear();}}catch(e){if(mounted)setState(()=>error='$e');}finally{if(mounted)setState(()=>busy=false);}}
 @override Widget build(BuildContext context){final t=trip;if(t==null)return Scaffold(appBar:AppBar(title:const Text('Private trip')),body:Center(child:error==null?const CircularProgressIndicator():Text(error!)));final members=(t['members'] as List).whereType<Map>().toList();final stay=t['stay'] as Map?;final me='${context.watch<AppState>().user?['_id']??context.watch<AppState>().user?['id']}';final total=num.tryParse('${stay?['estimatedStay']??t['budget']}')??0;final expected=num.tryParse('${t['people']}')??1;final confirmed=members.where((m)=>m['rsvp']=='yes').length;return Scaffold(appBar:AppBar(backgroundColor:Colors.red,foregroundColor:Colors.white,title:Text('${t['title']} · ${members.length} members')),body:ListView(padding:const EdgeInsets.fromLTRB(16,12,16,110),children:[Wrap(spacing:8,children:[for(final e in ['Chat','Stay','Crew','Budget'].asMap().entries)ChoiceChip(label:Text(e.value),selected:tab==e.key,onSelected:(_)=>setState(()=>tab=e.key))]),if(error!=null)Text(error!),if(tab==0)...[for(final m in (t['messages'] as List).whereType<Map>())Align(alignment:m['system']==true?Alignment.center:m['by']==me?Alignment.centerRight:Alignment.centerLeft,child:Card(color:m['by']==me?Colors.red.shade50:Colors.grey.shade100,child:Padding(padding:const EdgeInsets.all(12),child:Text('${m['name']??''}\n${m['text']}')))),TextField(controller:text,maxLength:1000,decoration:const InputDecoration(hintText:'Message your crew')),FilledButton(onPressed:busy?null:()=>act('message',{'text':text.text}),child:const Text('Send'))],if((tab==0||tab==1)&&stay!=null)Card(child:Column(children:[Photo(stay['photo']?.toString(),height:160),ListTile(title:Text('${stay['name']}'),subtitle:Text('Estimated ₹$total')),Wrap(children:[TextButton(onPressed:busy?null:()=>act('vote',{'hotelId':stay['hotelId'],'vote':'yes'}),child:const Text('Love it')),TextButton(onPressed:busy?null:()=>act('vote',{'hotelId':stay['hotelId'],'vote':'other'}),child:const Text('Other options')),TextButton(onPressed:()=>context.push('/hotel/${stay['hotelId']}'),child:const Text('Check rooms'))])])),if(tab==2)...[for(final m in members)ListTile(title:Text('${m['name']}'),subtitle:Text('${m['rsvp']}')),Wrap(children:[for(final v in ['yes','maybe','no'])TextButton(onPressed:busy?null:()=>act('rsvp',{'rsvp':v}),child:Text(v))])],if(tab==3)...[Text('Estimated total ₹$total'),Text('Expected split ₹${expected>0?(total/expected).ceil():0}'),Text(confirmed>0?'Confirmed split ₹${(total/confirmed).ceil()}':'No confirmed members')],if(t['owner']==me)FilledButton(onPressed:busy?null:()=>act('invite'),child:const Text('Invite friends on WhatsApp'))]));}
}
