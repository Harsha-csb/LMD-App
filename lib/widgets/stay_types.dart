import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';
import '../data/api.dart';
import '../state/app_state.dart';

/// Stay-type icons directly below the search box (approved design).
/// Only types that have stays near the guest appear (GET /stay-types). Tap → nearest-first search of that type.
class StayTypes extends StatefulWidget {
  const StayTypes({super.key});
  @override
  State<StayTypes> createState() => _StayTypesState();
}

class _StayTypesState extends State<StayTypes> {
  List types = [];
  String key = '';
  static const _look = <String, (IconData, Color, Color)>{
    'hotel': (Icons.apartment_outlined, Color(0xFF2563EB), Color(0xFFE8F0FE)),
    'villa': (Icons.home_outlined, Color(0xFF0F7A47), Color(0xFFE5F5EC)),
    'luxury-villa': (Icons.workspace_premium_outlined, Color(0xFFB45309), Color(0xFFFEF3E2)),
    'resort': (Icons.beach_access_outlined, Color(0xFF0891B2), Color(0xFFE0F7FA)),
    'camping': (Icons.change_history_outlined, Color(0xFF6D28D9), Color(0xFFF1ECFE)),
    'homestay': (Icons.cottage_outlined, Color(0xFFB71D53), Color(0xFFFBE7EE)),
  };

  void _load(AppState s) {
    final k = '${s.point?['lat']}|${s.point?['lng']}|${s.checkin}';
    if (s.point == null || k == key) return;
    key = k;
    api.stayTypes().then((t) {
      if (mounted) {
        setState(() => types = (t as List?) ?? []);
      }
    }).catchError((_) {});
  }

  @override
  Widget build(BuildContext context) {
    _load(context.watch<AppState>());
    if (types.isEmpty) return const SizedBox();   // nothing near the guest yet: no empty row
    return Padding(
      padding: const EdgeInsets.only(top: 18),
      child: SizedBox(height: 92, child: ListView.separated(
        scrollDirection: Axis.horizontal, padding: const EdgeInsets.symmetric(horizontal: 12),
        itemCount: types.length, separatorBuilder: (_, __) => const SizedBox(width: 6),
        itemBuilder: (_, i) {
          final t = types[i] as Map;
          final (icon, fg, bg) = _look['${t['key']}'] ?? _look['hotel']!;
          return Semantics(button: true, label: '${t['label']}, ${t['count']} near you', child: InkWell(
            borderRadius: BorderRadius.circular(18),
            onTap: () => context.push('/search?type=${Uri.encodeComponent('${t['key']}')}'),
            child: SizedBox(width: 64, child: Column(children: [
              Container(width: 52, height: 52, decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(18), boxShadow: const [BoxShadow(color: Color(0x0D121A2F), blurRadius: 6, offset: Offset(0, 2))]),
                  child: Icon(icon, color: fg, size: 24)),
              const SizedBox(height: 6),
              Text('${t['label']}', textAlign: TextAlign.center, maxLines: 2, style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, height: 1.13, color: Color(0xFF121A2F))),
            ])),
          ));
        },
      )),
    );
  }
}
